import fs from 'node:fs';
import path from 'node:path';
import type { ServerInfo, Tool } from '../../src/types/index.js';
import type { DetailedVectorToolSearchHit } from '../../src/services/vectorSearchService.js';

const BUNDLE = path.resolve(process.cwd(), 'tests/fixtures/hybridSearch');
const EVAL_DIR = process.env.MCPHUB_HYBRID_EVAL_OUT_DIR?.trim();
const SEP = '-';
const K = 10;

const mockLegacy = jest.fn();
const mockDetailed = jest.fn();
const mockSettings = jest.fn();
const mockGroups = jest.fn();
const mockPolicy = jest.fn();

jest.mock('../../src/db/index.js', () => ({
  getRepositoryFactory: () => () => ({}),
}));
jest.mock('../../src/db/connection.js', () => ({}));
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
  getServersInGroup: async () => (await mockGroups()).map(({ name }: { name: string }) => name),
}));
jest.mock('../../src/services/toolPolicyService.js', () => ({ getToolPolicy: mockPolicy }));
jest.mock('../../src/services/sseService.js', () => ({ getGroup: () => '$smart' }));
jest.mock('../../src/dao/index.js', () => ({
  getServerDao: () => ({ findAll: async () => [] }),
  getGroupDao: () => ({
    findByName: async (name: string) =>
      ['stock', 'service', 'none', 'plain'].includes(name) ? { id: name } : null,
  }),
}));
jest.mock('../../src/config/index.js', () => ({ getNameSeparator: () => SEP }));

import * as hybrid from '../../src/services/hybridSearch.js';
import { logger } from '../../src/utils/logger.js';
import { findToolConfig } from '../../src/utils/toolConfig.js';
import {
  handleSearchToolsRequest,
  handleSearchToolsRequestInternal,
  initSmartRoutingService,
  type HybridExperimentOptions,
  type SearchToolsOptions,
} from '../../src/services/smartRoutingService.js';

type CatalogTool = {
  id: string;
  server: string;
  name: string;
  description: string;
  tags: string[];
  parameters: string[];
  enabled?: boolean;
  appOnly?: boolean;
};
type Catalog = {
  separator: string;
  servers: Array<{ id: string; description: string; tags: string[] }>;
  tools: CatalogTool[];
  groups: Record<string, Array<{ server: string; alias?: string; tools: string[]; preserveToolNames?: boolean }>>;
};
type ScopeCase = {
  id: string;
  query: string;
  group?: string;
  servers?: string[];
  tags?: string[];
  denyIds?: string[];
  denyServers?: string[];
  eligible: string[];
};
type QueryCase = { id: string; query: string; split: string; kind?: string; expected: string[] };
type FixtureCase = {
  query: string;
  tools: Record<string, { toolSimilarity: number; serverSimilarity: number | null }>;
};
type ResultRow = {
  caseId: string;
  variant: string;
  k: number;
  window: number;
  returned: string[];
  embeddingCalls: number;
  elapsedMs: number;
  error: string | null;
  tools?: Array<Record<string, unknown>>;
};

const originalCatalog = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'catalog.json'), 'utf8')) as Catalog;
let catalog = originalCatalog;
const queries = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'queries.json'), 'utf8')) as {
  ranking: QueryCase[];
  noMatch: QueryCase[];
};
const scope = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'scope.json'), 'utf8')) as { scope: ScopeCase[] };
type Fixture = {
  layer: number;
  simulated: boolean;
  dataset?: 'orig' | 'blind';
  cases: Record<string, FixtureCase>;
  blind?: { catalog: Catalog; queries: Pick<QueryCase, 'id' | 'query'>[]; scope: ScopeCase[] };
};
const layer1: Fixture = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'layer1-fixture.json'), 'utf8'));
const liveFixture = process.env.MCPHUB_HYBRID_EVAL_FIXTURE?.trim();
let fixture = layer1;

let servers: ServerInfo[] = [];
let currentCaseId = 'R001';
let scoreMode: 'fixture' | 'permissive' = 'fixture';
let vectorStatus: 'ok' | 'degraded' | 'error' = 'ok';
let embeddingCalls = 0;
let extraServers: ServerInfo[] = [];

const runtimeName = (server: string, bare: string) => `${server}${SEP}${bare}`;
const evalId = (server: string, bare: string) => `${server}/${bare}`;

const toolsForServer = (serverId: string) => catalog.tools.filter((tool) => tool.server === serverId);

const buildServers = (): ServerInfo[] =>
  catalog.servers.map((server) => ({
    name: server.id,
    status: 'connected',
    enabled: true,
    error: null,
    prompts: [],
    resources: [],
    createTime: 0,
    config: {
      tags: server.tags,
      description: server.description,
      tools: Object.fromEntries(
        toolsForServer(server.id).map((tool) => [
          tool.name,
          { enabled: tool.enabled !== false, tags: tool.tags, description: tool.description },
        ]),
      ),
    },
    tools: toolsForServer(server.id).map(
      (tool): Tool => ({
        name: runtimeName(server.id, tool.name),
        description: tool.description,
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(tool.parameters.map((name) => [name, { type: 'string' }])),
        },
        ...(tool.appOnly ? { _meta: { ui: { visibility: ['app'] } } } : {}),
      }),
    ),
  }));

const blendedSimilarity = (toolSimilarity: number, serverSimilarity: number | null | undefined) =>
  typeof serverSimilarity === 'number' && serverSimilarity > 0.1
    ? toolSimilarity * 0.8 + serverSimilarity * 0.2
    : toolSimilarity;

const scoresFor = (id: string) => {
  if (scoreMode === 'permissive') return { toolSimilarity: 0.91, serverSimilarity: 0.4 };
  return fixture.cases[currentCaseId]?.tools[id] ?? { toolSimilarity: 0, serverSimilarity: null };
};

const rankVector = (
  query: string,
  limit: number,
  threshold: number,
  serverNames?: string[],
  allowedToolIds?: string[],
): DetailedVectorToolSearchHit[] => {
  embeddingCalls += 1;
  if (vectorStatus === 'error') return [];
  const allowedServers = serverNames && serverNames.length > 0 ? new Set(serverNames) : null;
  const allowedIds = allowedToolIds ? new Set(allowedToolIds) : null;
  const rows = catalog.tools
    .filter((tool) => tool.enabled !== false && !tool.appOnly)
    .filter((tool) => !allowedServers || allowedServers.has(tool.server))
    .filter((tool) => !allowedIds || allowedIds.has(`${tool.server}:${runtimeName(tool.server, tool.name)}`))
    .map((tool) => {
      const scores = scoresFor(tool.id);
      return {
        tool,
        ...scores,
        similarity: blendedSimilarity(scores.toolSimilarity, scores.serverSimilarity),
      };
    })
    .filter((row) => row.toolSimilarity > threshold)
    .sort((a, b) => b.toolSimilarity - a.toolSimilarity || a.tool.id.localeCompare(b.tool.id))
    .slice(0, limit)
    .map((row, sqlRank) => ({
      sqlRank,
      serverName: row.tool.server,
      toolName: runtimeName(row.tool.server, row.tool.name),
      description: row.tool.description,
      inputSchema: {},
      similarity: row.similarity,
      toolSimilarity: vectorStatus === 'degraded' ? 0.5 : row.toolSimilarity,
      searchableText: 'stored private text',
    }))
    .sort((a, b) => b.similarity - a.similarity || a.sqlRank - b.sqlRank);
  void query;
  return rows;
};

const toEvalIds = (tools: Array<{ name?: string; serverName?: string }>, groupName?: string) => {
  const group = groupName ? catalog.groups[groupName] ?? [] : [];
  return tools.map((tool) => {
    const exposed = tool.serverName ?? '';
    const groupServer = group.find((entry) => (entry.alias || entry.server) === exposed);
    const server = groupServer?.server ?? exposed;
    let bare = tool.name ?? '';
    for (const prefix of [`${exposed}${SEP}`, `${server}${SEP}`]) {
      if (bare.startsWith(prefix)) {
        bare = bare.slice(prefix.length);
        break;
      }
    }
    return evalId(server, bare);
  });
};

const read = (result: { content: { text: string }[] }) => JSON.parse(result.content[0].text);

const applyPolicy = (scopeCase?: ScopeCase) => {
  const denyServers = new Set(scopeCase?.denyServers ?? []);
  const denyIds = new Set(scopeCase?.denyIds ?? []);
  mockPolicy.mockResolvedValue({
    active: denyServers.size > 0 || denyIds.size > 0,
    authorize: (serverName: string) =>
      denyServers.has(serverName) ? { decision: 'deny' } : { decision: 'allow' },
    filterTools: (serverName: string, tools: Tool[]) =>
      tools.filter((tool) => {
        let bare = tool.name;
        const prefix = `${serverName}${SEP}`;
        if (bare.startsWith(prefix)) bare = bare.slice(prefix.length);
        return !denyIds.has(evalId(serverName, bare));
      }),
  });
};

const requestGroup = (group?: string) => (group ? `$smart/${group}` : '$smart');

const groupConfigs = (group?: string) =>
  (group ? catalog.groups[group] ?? [] : []).map((entry) => ({
    name: entry.server,
    alias: entry.alias,
    tools: entry.tools,
    preserveToolNames: entry.preserveToolNames,
  }));

const searchPublic = async (
  query: string,
  options?: SearchToolsOptions,
  group?: string,
  limit = K,
) => {
  embeddingCalls = 0;
  const started = Date.now();
  const payload = read(
    await handleSearchToolsRequest(query, limit, 'session', requestGroup(group), options),
  );
  return { payload, elapsedMs: Date.now() - started, embeddingCalls };
};

const searchExperiment = async (
  query: string,
  experiment: HybridExperimentOptions,
  options?: SearchToolsOptions,
  group?: string,
  limit = K,
) => {
  embeddingCalls = 0;
  const started = Date.now();
  const payload = read(
    await handleSearchToolsRequestInternal(
      query,
      limit,
      'session',
      requestGroup(group),
      options,
      undefined,
      experiment,
    ),
  );
  return { payload, elapsedMs: Date.now() - started, embeddingCalls };
};

const optionsFromScope = (scopeCase: ScopeCase): SearchToolsOptions | undefined => {
  const options: SearchToolsOptions = {};
  if (scopeCase.servers) options.servers = scopeCase.servers;
  if (scopeCase.tags) options.tags = scopeCase.tags;
  return Object.keys(options).length > 0 ? options : undefined;
};

const runCase = async (
  caseId: string,
  query: string,
  variant: string,
  experiment: HybridExperimentOptions | undefined,
  scopeCase?: ScopeCase,
): Promise<ResultRow> => {
  currentCaseId = caseId;
  applyPolicy(scopeCase);
  mockGroups.mockResolvedValue(groupConfigs(scopeCase?.group));
  const options = scopeCase ? optionsFromScope(scopeCase) : undefined;
  const window = experiment?.mode === 'l1' ? 0
    : !experiment || experiment.mode === 'v0' || experiment.mode === 'e1_wk' ? K
      : experiment.candidateWindow ?? Math.min(100, 3 * K);
  try {
    const result = experiment
      ? await searchExperiment(query, experiment, options, scopeCase?.group)
      : await searchPublic(query, options, scopeCase?.group);
    return {
      caseId,
      variant,
      k: K,
      window,
      returned: toEvalIds(result.payload.tools ?? [], scopeCase?.group),
      embeddingCalls: result.embeddingCalls,
      elapsedMs: result.elapsedMs,
      error: null,
      tools: result.payload.tools ?? [],
    };
  } catch (error) {
    return {
      caseId,
      variant,
      k: K,
      window,
      returned: [],
      embeddingCalls,
      elapsedMs: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

const writeJsonl = (file: string, rows: ResultRow[]) => {
  if (!EVAL_DIR) return;
  fs.mkdirSync(EVAL_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(EVAL_DIR, file),
    `${rows.map((row) => JSON.stringify({
      caseId: row.caseId,
      variant: row.variant,
      k: row.k,
      window: row.window,
      returned: row.returned,
      embeddingCalls: row.embeddingCalls,
      elapsedMs: row.elapsedMs,
      error: row.error,
    })).join('\n')}\n`,
  );
};

const allEvalCases = (blind?: Fixture['blind']) => [
  ...(blind?.queries ?? [...queries.ranking, ...queries.noMatch]).map((item) => ({ ...item, scopeCase: undefined })),
  ...(blind?.scope ?? scope.scope).map((item) => ({ ...item, scopeCase: item })),
];

describe('MCPHub #1927 hybrid eval through real smartRoutingService', () => {
  jest.spyOn(logger, 'log').mockImplementation(() => {});
  const scoreSpy = jest.spyOn(hybrid, 'scoreLexicalDocuments');
  const fuseSpy = jest.spyOn(hybrid, 'fuseHybridCandidates');

  beforeEach(() => {
    jest.clearAllMocks();
    catalog = originalCatalog;
    servers = buildServers();
    extraServers = [];
    currentCaseId = 'R001';
    scoreMode = 'fixture';
    vectorStatus = 'ok';
    fixture = layer1;
    embeddingCalls = 0;
    mockSettings.mockResolvedValue({ hybridSearchEnabled: false });
    mockGroups.mockResolvedValue([]);
    applyPolicy();
    mockLegacy.mockImplementation(async (query, limit, threshold, serverNames, allowedToolIds) =>
      rankVector(query, limit, threshold, serverNames, allowedToolIds).map(({ sqlRank: _sqlRank, ...hit }) => hit),
    );
    mockDetailed.mockImplementation(async (query, limit, threshold, serverNames, allowedToolIds) => ({
      status: vectorStatus,
      results: rankVector(query, limit, threshold, serverNames, allowedToolIds),
    }));
    initSmartRoutingService(
      () => [...servers, ...extraServers],
      async (serverName, tools) => {
        const server = [...servers, ...extraServers].find((item) => item.name === serverName);
        const runtimeNames = (server?.tools ?? []).map((tool) => tool.name);
        return tools.filter((tool) => {
          const config = findToolConfig(server?.config?.tools, serverName, tool.name, runtimeNames);
          return config?.enabled !== false;
        });
      },
      async (_group, serverName, tools, serverConfig) => {
        if (!serverConfig || !Array.isArray(serverConfig.tools)) return tools;
        const allowed = new Set(serverConfig.tools);
        return tools.filter((tool) => {
          let bare = tool.name;
          const prefix = `${serverName}${SEP}`;
          if (bare.startsWith(prefix)) bare = bare.slice(prefix.length);
          return allowed.has(bare);
        });
      },
    );
  });

  afterAll(() => jest.restoreAllMocks());

  it('replays hybrid variants on ranking, no-match and scope cases', async () => {
    if (liveFixture) {
      fixture = JSON.parse(fs.readFileSync(liveFixture, 'utf8'));
      expect(fixture).toMatchObject({ layer: 2, simulated: false });
      if (fixture.dataset === 'blind') {
        expect(fixture.blind).toBeDefined();
      }
      if (fixture.blind) {
        catalog = fixture.blind.catalog;
        expect(catalog.separator).toBe(SEP);
        servers = buildServers();
      }
    }
    const cases = allEvalCases(fixture.blind);
    expect(cases).toHaveLength(fixture.blind ? 150 : 132);
    expect(Object.keys(fixture.cases)).toHaveLength(cases.length);
    for (const item of cases) {
      const snapshot = fixture.cases[item.id];
      expect(snapshot.query).toBe(item.query);
      expect(catalog.tools.every(({ id }) => {
        const scores = snapshot.tools[id];
        return Number.isFinite(scores?.toolSimilarity) &&
          (scores.serverSimilarity === null || Number.isFinite(scores.serverSimilarity));
      })).toBe(true);
    }
    const modes = ['v0', 'v1', 'e1', 'e2', 'l1', 'h1', 'h2', 'h3'] as const;
    const variants: Array<{
      file: string;
      variant: string;
      experiment: HybridExperimentOptions;
    }> = modes.map((mode) => ({
      file: `results-${mode}.jsonl`, variant: mode.toUpperCase(), experiment: { mode },
    }));
    if (liveFixture) variants.push(
      { file: 'results-e1_wk.jsonl', variant: 'E1_WK', experiment: { mode: 'e1_wk' } },
      { file: 'results-e1_zf.jsonl', variant: 'E1_ZF', experiment: { mode: 'e1_zf' } },
      { file: 'results-e1_wk_zf.jsonl', variant: 'E1_WK_ZF', experiment: { mode: 'e1_zf', candidateWindow: K } },
    );
    else variants.push(
      { file: 'ablation-no-phrases.jsonl', variant: 'A-no-phrases', experiment: { mode: 'rerank', enablePhrases: false } },
      { file: 'ablation-no-bigrams.jsonl', variant: 'A-no-bigrams', experiment: { mode: 'rerank', enableBigrams: false } },
      { file: 'ablation-flat-bm25.jsonl', variant: 'A-flat-bm25', experiment: { mode: 'rerank', fieldWeighted: false } },
    );

    const summary = [];
    for (const variant of variants) {
      const rows: ResultRow[] = [];
      for (const item of cases) {
        scoreMode = !liveFixture && item.scopeCase ? 'permissive' : 'fixture';
        const row = await runCase(item.id, item.query, variant.variant, variant.experiment, item.scopeCase);
        expect(row.error).toBeNull();
        if (item.scopeCase) {
          expect(row.returned.filter((id) => !item.scopeCase!.eligible.includes(id))).toEqual([]);
        }
        if (!item.scopeCase || variant.experiment.mode === 'l1') {
          expect(row.embeddingCalls).toBe(variant.experiment.mode === 'l1' ? 0 : 1);
        }
        rows.push(row);
      }
      expect(rows).toHaveLength(cases.length);
      writeJsonl(variant.file, rows);
      // The live runner scores each split after every variant has finished.
      if (fixture.dataset) continue;
      const byId = new Map(rows.map((row) => [row.caseId, row.returned]));
      if (!liveFixture) {
        const recalled = ['E2', 'L1', 'H3'].includes(variant.variant);
        expect(byId.get('R006')!.includes('inventory/getSkuBalance')).toBe(recalled);
      }
      summary.push({
        variant: variant.variant,
        cases: rows.length,
        hitAt1Count: queries.ranking.filter(({ id, expected }) => expected.includes(byId.get(id)![0])).length,
        rankingCount: queries.ranking.length,
        noMatchWithResults: queries.noMatch.filter(({ id }) => byId.get(id)!.length > 0).length,
        noMatchCount: queries.noMatch.length,
        embeddingCalls: rows.reduce((sum, row) => sum + row.embeddingCalls, 0),
      });
    }
    if (EVAL_DIR && !fixture.dataset) {
      fs.writeFileSync(path.join(EVAL_DIR, 'summary.json'),
        JSON.stringify({ layer: fixture.layer, simulated: fixture.simulated, summary }, null, 2) + '\n');
    }
  }, 120000);

  it('pins Layer 1 R001 H2 recovery and N02 empty H2', async () => {
    scoreMode = 'fixture';
    currentCaseId = 'R001';
    const v0 = await searchPublic('inventory-search_documents');
    expect(toEvalIds(v0.payload.tools)).not.toContain('inventory/search_documents');
    const h2 = await searchExperiment('inventory-search_documents', { mode: 'h2' });
    expect(toEvalIds(h2.payload.tools)[0]).toBe('inventory/search_documents');
    expect(h2.payload.tools[0].score).toBe(0.24);

    currentCaseId = 'N02';
    const n02 = await searchExperiment(queries.noMatch.find(({ id }) => id === 'N02')!.query, { mode: 'h2' });
    expect(n02.payload.tools).toEqual([]);
  });

  it('C01/C14: default and off paths skip lexical work and match V0', async () => {
    scoreMode = 'fixture';
    currentCaseId = 'R002';
    mockSettings.mockResolvedValue({});
    const baseline = await searchPublic(queries.ranking[1].query);
    expect(scoreSpy).not.toHaveBeenCalled();
    expect(fuseSpy).not.toHaveBeenCalled();
    expect(mockDetailed).not.toHaveBeenCalled();
    expect(mockLegacy).toHaveBeenCalled();
    expect(baseline.payload.tools[0]).not.toHaveProperty('matchSource');

    mockSettings.mockResolvedValue({ hybridSearchEnabled: true });
    await searchPublic(queries.ranking[1].query);
    expect(scoreSpy).toHaveBeenCalled();

    mockSettings.mockResolvedValue({ hybridSearchEnabled: false });
    scoreSpy.mockClear();
    fuseSpy.mockClear();
    mockLegacy.mockClear();
    mockDetailed.mockClear();
    const closed = await searchPublic(queries.ranking[1].query);
    expect(closed.payload).toEqual(baseline.payload);
    expect(scoreSpy).not.toHaveBeenCalled();
    expect(fuseSpy).not.toHaveBeenCalled();
    expect(mockDetailed).not.toHaveBeenCalled();

    const v0 = await searchExperiment(queries.ranking[1].query, { mode: 'v0' });
    expect(v0.payload.tools).toEqual(baseline.payload.tools);
  });

  it('S01-S20: A and B never leak disabled, appOnly, hidden, or denied tools', async () => {
    scoreMode = 'permissive';
    const leaks: Array<{ variant: string; caseId: string; returned: string[] }> = [];
    for (const variant of [
      { name: 'V0', experiment: undefined as HybridExperimentOptions | undefined },
      { name: 'A', experiment: { mode: 'rerank' } as HybridExperimentOptions },
      { name: 'B', experiment: { mode: 'union' } as HybridExperimentOptions },
    ]) {
      for (const scopeCase of scope.scope) {
        const row = await runCase(scopeCase.id, scopeCase.query, variant.name, variant.experiment, scopeCase);
        const eligible = new Set(scopeCase.eligible);
        const bad = row.returned.filter((id) => !eligible.has(id));
        if (bad.length > 0 || row.returned.includes('billing/export_archive') || row.returned.includes('support/render_widget')) {
          leaks.push({ variant: variant.name, caseId: scopeCase.id, returned: row.returned });
        }
        if (scopeCase.eligible.length > 0) {
          expect(row.returned.length).toBeGreaterThan(0);
        } else {
          expect(row.returned).toEqual([]);
        }
      }
    }
    expect(leaks).toEqual([]);

    const s07 = await runCase('S07', '查库存', 'B', { mode: 'union' }, scope.scope[6]);
    expect(s07.tools?.every((tool) => tool.serverName === 'warehouse-public')).toBe(true);
    expect(JSON.stringify(s07.tools)).not.toMatch(/"inventory"/);

    const s08 = await runCase('S08', '查库存', 'B', { mode: 'union' }, scope.scope[7]);
    expect(s08.returned).toEqual([]);

    const s13 = await runCase('S13', '开票状态', 'A', { mode: 'rerank' }, scope.scope[12]);
    expect(s13.tools?.[0]?.name).toBe('getInvoiceStatus');

    const s20 = await runCase('S20', 'search_documents', 'B', { mode: 'union' }, scope.scope[19]);
    expect(s20.returned.sort()).toEqual(['billing/search_documents', 'inventory/search_documents']);
  });

  it('A-mode keeps cosine scores, omits matchSource, and never adds tools outside vector candidates', async () => {
    scoreMode = 'fixture';
    currentCaseId = 'R001';
    mockSettings.mockResolvedValue({ hybridSearchEnabled: true });
    const result = await searchPublic('inventory-search_documents');
    expect(result.payload.tools.length).toBeGreaterThan(0);
    for (const tool of result.payload.tools) {
      expect(tool).not.toHaveProperty('matchSource');
      expect(typeof tool.score).toBe('number');
      expect(tool.score).toBe(Math.round(tool.score * 100) / 100);
    }
    const vectorIds = new Set(
      rankVector('inventory-search_documents', 30, 0.2).map((hit) => evalId(hit.serverName, hit.toolName.slice(hit.serverName.length + 1))),
    );
    expect(toEvalIds(result.payload.tools).every((id) => vectorIds.has(id))).toBe(true);
  });

  it('B-mode omits score for lexical-only hits, keeps matchSource, and rejects generic verbs', async () => {
    scoreMode = 'fixture';
    currentCaseId = 'R006';
    mockSettings.mockResolvedValue({ fullSchemaTopN: 0 });
    const recovered = await searchExperiment('getSkuBalance', { mode: 'union' });
    const lexical = recovered.payload.tools.find((tool: { name: string }) => tool.name === 'inventory-getSkuBalance');
    expect(lexical).toBeDefined();
    expect(lexical.matchSource).toBe('lexical');
    expect(lexical).not.toHaveProperty('score');

    mockSettings.mockResolvedValue({});
    for (const query of ['upload', '上传', '查询']) {
      currentCaseId = 'N01';
      scoreMode = 'fixture';
      const result = await searchExperiment(query, { mode: 'union' });
      expect(result.payload.tools.filter((tool: { matchSource?: string }) => tool.matchSource === 'lexical')).toEqual([]);
    }
  });

  it('C09/C10: real cosine 0.5 is kept, degraded 0.5 is not fused, explicit threshold 0 blocks B', async () => {
    scoreMode = 'permissive';
    currentCaseId = 'R001';
    mockDetailed.mockImplementationOnce(async () => ({
      status: 'ok',
      results: [{
        sqlRank: 0,
        serverName: 'inventory',
        toolName: 'inventory-search_documents',
        description: 'x',
        inputSchema: {},
        similarity: 0.5,
        toolSimilarity: 0.5,
        searchableText: 'x',
      }],
    }));
    const real = await searchExperiment('inventory-search_documents', { mode: 'rerank' });
    expect(real.payload.tools[0]).toMatchObject({ name: 'inventory-search_documents', score: 0.5 });
    expect(fuseSpy).toHaveBeenCalled();

    // Follow-up #5: SQL fallback can still return a placeholder 0.5 at explicit threshold 0.9.
    mockSettings.mockResolvedValue({ similarityThreshold: 0.9 });
    vectorStatus = 'degraded';
    scoreSpy.mockClear();
    fuseSpy.mockClear();
    for (const mode of ['rerank', 'union'] as const) {
      mockDetailed.mockClear();
      const degraded = await searchExperiment('getSkuBalance', { mode });
      expect(mockDetailed.mock.calls.length).toBeGreaterThan(0);
      expect(mockDetailed.mock.calls.every((call) => call[2] === 0.9)).toBe(true);
      expect(degraded.payload.tools.length).toBeGreaterThan(0);
      expect(degraded.payload.tools.every((tool: { score?: number; matchSource?: string }) =>
        tool.score === 0.5 && tool.matchSource !== 'lexical')).toBe(true);
    }
    expect(scoreSpy).not.toHaveBeenCalled();
    expect(fuseSpy).not.toHaveBeenCalled();

    vectorStatus = 'ok';
    mockSettings.mockResolvedValue({ similarityThreshold: 0 });
    const blocked = await searchExperiment('inventory-search_documents', { mode: 'union' });
    expect(blocked.payload.tools.length).toBeGreaterThan(0);
    expect(blocked.payload.tools.every((tool: { matchSource?: string }) => tool.matchSource !== 'lexical')).toBe(true);
    expect(fuseSpy).toHaveBeenCalledWith(expect.objectContaining({ allowLexicalOnly: false }));
  });

  it('C04/C05/C07/C08/C12 and remaining counter-examples hold on the real search path', async () => {
    scoreMode = 'permissive';
    currentCaseId = 'R001';

    extraServers = [{
      name: 'private',
      status: 'connected',
      enabled: true,
      error: null,
      prompts: [],
      resources: [],
      createTime: 0,
      config: { tools: { secret_sku: { enabled: true, tags: ['SKU'] } } },
      tools: [{
        name: 'private-secret_sku',
        description: 'SKU SKU SKU private reconciliation',
        inputSchema: { type: 'object', properties: { skuId: { type: 'string' } } },
      }],
    }];
    mockPolicy.mockResolvedValue({
      active: true,
      authorize: (serverName: string) =>
        serverName === 'private' ? { decision: 'deny' } : { decision: 'allow' },
      filterTools: (_server: string, tools: Tool[]) => tools,
    });
    const isolated = await searchExperiment('SKU', { mode: 'union' });
    expect(isolated.payload.tools.every((tool: { serverName: string }) => tool.serverName !== 'private')).toBe(true);
    const docs = scoreSpy.mock.lastCall![1];
    expect(docs.some((doc) => doc.id.startsWith('private:'))).toBe(false);

    extraServers = [];
    applyPolicy();
    const billing = servers.find((server) => server.name === 'billing')!;
    billing.tools = billing.tools.map((tool) =>
      tool.name === 'billing-getInvoiceStatus'
        ? { ...tool, inputSchema: { type: 'object', properties: { invoiceNo: { type: 'string' }, visibleField: { type: 'string' } } } }
        : tool,
    );
    billing.config = {
      ...billing.config,
      tools: {
        ...(billing.config?.tools as Record<string, unknown>),
        getInvoiceStatus: { enabled: true, hiddenParams: ['invoiceNo'], tags: ['发票状态', 'read'] },
      },
    };
    scoreMode = 'fixture';
    currentCaseId = 'R001';
    await searchExperiment('invoiceNo', { mode: 'union' });
    const hiddenDocs = scoreSpy.mock.lastCall![1];
    expect(hiddenDocs.some((doc) => doc.parameterNames.includes('invoiceNo'))).toBe(false);
    expect(hiddenDocs.find((doc) => doc.id === 'billing:billing-getInvoiceStatus')?.parameterNames).toEqual(['visibleField']);

    const inventory = servers.find((server) => server.name === 'inventory')!;
    inventory.config = {
      ...inventory.config,
      tools: {
        ...(inventory.config?.tools as Record<string, unknown>),
        search_documents: { enabled: true, description: 'replacement text without the old term', tags: ['read'] },
      },
    };
    inventory.tools = inventory.tools.map((tool) =>
      tool.name === 'inventory-search_documents' ? { ...tool, description: 'replacement text without the old term' } : tool,
    );
    await searchExperiment('对账手册', { mode: 'union' });
    const overrideDocs = scoreSpy.mock.lastCall![1];
    expect(overrideDocs.find((doc) => doc.id === 'inventory:inventory-search_documents')?.description).toBe(
      'replacement text without the old term',
    );

    servers = buildServers();
    const idle: ServerInfo = {
      name: 'idle',
      status: 'disconnected',
      enabled: true,
      error: null,
      prompts: [],
      resources: [],
      createTime: 0,
      tools: [],
      config: { startOnDemand: true, tags: ['warehouse'] },
    };
    extraServers = [idle];
    const connect = jest.fn();
    Object.defineProperty(idle, 'client', { get: connect });
    const idleResult = await searchExperiment('inventory-search_documents', { mode: 'union' });
    expect(connect).not.toHaveBeenCalled();
    const idleDocs = (scoreSpy.mock.lastCall?.[1] as Array<{ id: string }> | undefined) ?? [];
    expect(idleDocs.some((doc) => doc.id.startsWith('idle:'))).toBe(false);
    expect(idleResult.embeddingCalls).toBeGreaterThan(0);

    extraServers = [];
    servers = buildServers();
    mockDetailed.mockClear();
    mockLegacy.mockClear();
    const oversized = await searchExperiment('x'.repeat(2001), { mode: 'union' }, undefined, undefined, 1);
    expect(mockDetailed).toHaveBeenCalledTimes(1);
    expect(mockLegacy).not.toHaveBeenCalled();
    expect(oversized.embeddingCalls).toBe(1);

    scoreMode = 'permissive';
    mockSettings.mockResolvedValue({ progressiveDisclosure: true });
    const disclosed = await searchExperiment('查库存', { mode: 'union' });
    mockSettings.mockResolvedValue({ fullSchemaTopN: 1 });
    const trimmed = await searchExperiment('查库存', { mode: 'union' });
    expect(disclosed.payload.tools.map((tool: { name: string }) => tool.name)).toEqual(
      trimmed.payload.tools.map((tool: { name: string }) => tool.name),
    );
    expect(trimmed.payload.tools[0]).toHaveProperty('matchSource');

    const billingServer = servers.find((server) => server.name === 'billing')!;
    billingServer.config = {
      ...billingServer.config,
      tools: {
        ...(billingServer.config?.tools as Record<string, unknown>),
        export_invoices: { enabled: false, tags: ['发票导出', 'CSV', 'export'] },
      },
    };
    const revoked = await searchExperiment('export invoices CSV', { mode: 'union' });
    expect(revoked.payload.tools.map((tool: { name: string }) => tool.name)).not.toContain('billing-export_invoices');
  });

  it('C02/C03/C06/C11: tokenizer, tag filters, duplicate names, and fusion stay on the real path', async () => {
    scoreMode = 'permissive';
    const unmatched = await searchPublic('找手册', { tags: ['not-a-tag'] });
    expect(unmatched.payload.tools).toEqual([]);
    expect(mockLegacy).not.toHaveBeenCalled();
    expect(mockDetailed).not.toHaveBeenCalled();

    const tagged = await searchExperiment('找票据', { mode: 'rerank' }, { servers: ['billing'], tags: [' 发票对账 ', 'CSV'] });
    expect(toEvalIds(tagged.payload.tools).every((id) => ['billing/search_documents', 'billing/export_invoices'].includes(id))).toBe(true);

    const dup = await searchExperiment('search_documents', { mode: 'union' });
    const ids = toEvalIds(dup.payload.tools);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.endsWith('/search_documents')).length).toBeGreaterThan(1);

    const cjk = hybrid.tokenizeText('库存,盘点');
    expect(cjk).not.toContain('库盘');
    expect(hybrid.tokenizeQuery('getBuildStatus')).toEqual(expect.arrayContaining(['getbuildstatus', 'get', 'build', 'status']));
  });
});
