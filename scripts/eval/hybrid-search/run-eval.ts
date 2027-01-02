import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearLexicalTokenCache,
  getLexicalTokenCacheStats,
} from '../../../src/services/hybridSearch.js';
import {
  BASE_CATALOG,
  EVAL_QUERIES,
  UNIFIED_EVAL_LIMIT,
  generateSyntheticCatalog,
  type QueryCategory,
} from './corpus.js';
import { runStrategy, runStrategyWithMeta, type StrategyName } from './strategies.js';

interface AggregateMetrics {
  strategy: StrategyName;
  rankingQueries: number;
  recallAt1: number;
  recallAt3: number;
  recallAt5: number;
  recallAt10: number;
  mrrAt10: number;
  noMatchQueries: number;
  noMatchFalsePositives: number;
  securityCases: number;
  accessLeaks: number;
  explicitThresholdCases: number;
  explicitThresholdViolations: number;
  explicitPositiveCases: number;
  explicitPositiveRecalled: number;
  outside3kExplicitPassed: boolean;
  outside3kExplicitScore: number | null;
  outside3kNegativePassed: boolean;
  byCategory: Record<string, { count: number; recallAt1: number; recallAt5: number; recallAt10: number; mrrAt10: number }>;
}

type BenchMode =
  | 'vector-only'
  | 'rerank-no-cache'
  | 'rerank-warm'
  | 'union-no-cache'
  | 'union-warm';

interface PathTimingSummary {
  count: number;
  meanMs: number;
  p95Ms: number;
}

interface BenchmarkRow {
  catalogSize: number;
  mode: BenchMode;
  iterations: number;
  isolatedProcess: boolean;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  fusion: PathTimingSummary;
  fallback: PathTimingSummary;
  heapUsedMB: number;
  heapDeltaKB: number;
  rssMB: number;
  cacheEntries: number;
  cacheBytes: number;
  stageHits: number;
  stageMisses: number;
  gcAvailable: boolean;
}

const STRATEGIES: StrategyName[] = ['vector-only', 'rerank', 'independent-bm25-rrf'];
const BENCH_SIZES = [50, 200, 500, 1000, 2000];
const BENCH_MODES: BenchMode[] = [
  'vector-only',
  'rerank-no-cache',
  'rerank-warm',
  'union-no-cache',
  'union-warm',
];
const BENCH_QUERIES = [
  'reconcile SKU-12',
  'getBuildStatus pipeline',
  '库存盘点',
  '发货跟踪',
  'invoice ledger audit',
];

const round = (n: number, digits = 3) => Number(n.toFixed(digits));

const percentile = (sorted: readonly number[], p: number): number => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
};

const summarizeSamples = (samples: number[]): PathTimingSummary => {
  if (samples.length === 0) return { count: 0, meanMs: 0, p95Ms: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: samples.length,
    meanMs: round(samples.reduce((s, v) => s + v, 0) / samples.length, 2),
    p95Ms: round(percentile(sorted, 95), 2),
  };
};

const maybeGc = (): boolean => {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === 'function') {
    gc();
    return true;
  }
  return false;
};

const evaluateStrategy = (strategy: StrategyName): AggregateMetrics => {
  let rankingQueries = 0;
  let hits1 = 0;
  let hits3 = 0;
  let hits5 = 0;
  let hits10 = 0;
  let mrrSum = 0;
  let noMatchQueries = 0;
  let noMatchFalsePositives = 0;
  let securityCases = 0;
  let accessLeaks = 0;
  let explicitThresholdCases = 0;
  let explicitThresholdViolations = 0;
  let explicitPositiveCases = 0;
  let explicitPositiveRecalled = 0;
  let outside3kExplicitPassed = false;
  let outside3kExplicitScore: number | null = null;
  let outside3kNegativePassed = true;
  const byCategory: Record<
    string,
    { count: number; r1: number; r5: number; r10: number; mrr: number }
  > = {};

  for (const qc of EVAL_QUERIES) {
    const results = runStrategy(strategy, BASE_CATALOG, qc);
    const returnedIds = results.map((hit) => hit.id);

    if (qc.forbiddenIds && qc.forbiddenIds.length > 0) {
      securityCases += 1;
      if (qc.forbiddenIds.some((id) => returnedIds.includes(id))) {
        accessLeaks += 1;
      }
    }
    if (qc.explicitThreshold) {
      explicitThresholdCases += 1;
      const violated = results.some(
        (hit) => hit.score === undefined || !Number.isFinite(hit.score) || !(hit.score > qc.threshold),
      );
      if (violated) explicitThresholdViolations += 1;
      if (qc.expectedIds.length > 0) {
        explicitPositiveCases += 1;
        if (qc.expectedIds.every((id) => returnedIds.includes(id))) {
          explicitPositiveRecalled += 1;
        }
      }
      if (qc.id === 'THR-04') {
        const hit = results.find((item) => item.id === 'warehouse:search_documents');
        outside3kExplicitPassed = Boolean(hit && hit.score === 0.58);
        outside3kExplicitScore = hit?.score ?? null;
      }
      if (qc.id === 'THR-05') {
        outside3kNegativePassed = !returnedIds.includes('billing:sync_order_ledger') && !violated;
      }
    }

    if (qc.category === 'no_match') {
      noMatchQueries += 1;
      if (returnedIds.length > 0) noMatchFalsePositives += 1;
      continue;
    }
    if (qc.expectedIds.length === 0) {
      continue;
    }

    rankingQueries += 1;
    const expected = new Set(qc.expectedIds);
    const firstRank = returnedIds.findIndex((id) => expected.has(id));
    const rr = firstRank >= 0 ? 1 / (firstRank + 1) : 0;
    const r1 = firstRank === 0 ? 1 : 0;
    const r3 = firstRank >= 0 && firstRank < 3 ? 1 : 0;
    const r5 = firstRank >= 0 && firstRank < 5 ? 1 : 0;
    const r10 = firstRank >= 0 && firstRank < 10 ? 1 : 0;

    hits1 += r1;
    hits3 += r3;
    hits5 += r5;
    hits10 += r10;
    mrrSum += rr;

    const bucket = (byCategory[qc.category] ??= { count: 0, r1: 0, r5: 0, r10: 0, mrr: 0 });
    bucket.count += 1;
    bucket.r1 += r1;
    bucket.r5 += r5;
    bucket.r10 += r10;
    bucket.mrr += rr;
  }

  const formattedCategories: AggregateMetrics['byCategory'] = {};
  for (const [cat, stats] of Object.entries(byCategory)) {
    formattedCategories[cat as QueryCategory] = {
      count: stats.count,
      recallAt1: round(stats.r1 / stats.count),
      recallAt5: round(stats.r5 / stats.count),
      recallAt10: round(stats.r10 / stats.count),
      mrrAt10: round(stats.mrr / stats.count),
    };
  }

  return {
    strategy,
    rankingQueries,
    recallAt1: round(hits1 / rankingQueries),
    recallAt3: round(hits3 / rankingQueries),
    recallAt5: round(hits5 / rankingQueries),
    recallAt10: round(hits10 / rankingQueries),
    mrrAt10: round(mrrSum / rankingQueries),
    noMatchQueries,
    noMatchFalsePositives,
    securityCases,
    accessLeaks,
    explicitThresholdCases,
    explicitThresholdViolations,
    explicitPositiveCases,
    explicitPositiveRecalled,
    outside3kExplicitPassed,
    outside3kExplicitScore,
    outside3kNegativePassed,
    byCategory: formattedCategories,
  };
};

const modeToConfig = (mode: BenchMode): { strategy: StrategyName; noCache: boolean } => {
  switch (mode) {
    case 'vector-only':
      return { strategy: 'vector-only', noCache: false };
    case 'rerank-no-cache':
      return { strategy: 'rerank', noCache: true };
    case 'rerank-warm':
      return { strategy: 'rerank', noCache: false };
    case 'union-no-cache':
      return { strategy: 'independent-bm25-rrf', noCache: true };
    case 'union-warm':
      return { strategy: 'independent-bm25-rrf', noCache: false };
  }
};

const runWorkerBench = (catalogSize: number, mode: BenchMode): BenchmarkRow => {
  const { strategy, noCache } = modeToConfig(mode);
  const catalog = generateSyntheticCatalog(catalogSize);
  const vectorScores = Object.fromEntries(
    catalog.slice(0, 30).map((tool, idx) => [tool.id, Number((0.9 - idx * 0.01).toFixed(4))]),
  );
  const iterations = noCache ? BENCH_QUERIES.length : catalogSize >= 1000 ? 10 : 20;

  const makeCase = (query: string, idx: number) => ({
    id: `BENCH-${catalogSize}-${mode}-${idx}`,
    category: 'exact_identifier' as const,
    query,
    expectedIds: [],
    threshold: 0.2,
    explicitThreshold: false,
    limit: UNIFIED_EVAL_LIMIT,
    vectorScores,
    note: 'benchmark',
  });

  clearLexicalTokenCache();
  if (!noCache && strategy !== 'vector-only') {
    runStrategyWithMeta(strategy, catalog, makeCase(BENCH_QUERIES[0], -1));
  }
  const gcAvailable = maybeGc();
  const statsBefore = getLexicalTokenCacheStats();
  const heapBefore = process.memoryUsage().heapUsed;
  const allSamples: number[] = [];
  const fusionSamples: number[] = [];
  const fallbackSamples: number[] = [];

  for (let i = 0; i < iterations; i++) {
    if (noCache && strategy !== 'vector-only') {
      clearLexicalTokenCache();
    }
    const q = makeCase(BENCH_QUERIES[i % BENCH_QUERIES.length], i);
    const start = performance.now();
    const res = runStrategyWithMeta(strategy, catalog, q);
    const elapsed = performance.now() - start;
    allSamples.push(elapsed);
    if (res.path === 'fusion') fusionSamples.push(elapsed);
    if (res.path === 'fallback') fallbackSamples.push(elapsed);
  }

  const memAfter = process.memoryUsage();
  const statsAfter = getLexicalTokenCacheStats();
  const sorted = [...allSamples].sort((a, b) => a - b);

  // no-cache clears inside each iteration, so counters reflect the final query pass.
  const stageHits = noCache ? statsAfter.hits : statsAfter.hits - statsBefore.hits;
  const stageMisses = noCache ? statsAfter.misses : statsAfter.misses - statsBefore.misses;

  return {
    catalogSize,
    mode,
    iterations,
    isolatedProcess: true,
    meanMs: round(allSamples.reduce((s, v) => s + v, 0) / allSamples.length, 2),
    p50Ms: round(percentile(sorted, 50), 2),
    p95Ms: round(percentile(sorted, 95), 2),
    p99Ms: round(percentile(sorted, 99), 2),
    fusion: summarizeSamples(fusionSamples),
    fallback: summarizeSamples(fallbackSamples),
    heapUsedMB: round(memAfter.heapUsed / (1024 * 1024), 2),
    heapDeltaKB: round((memAfter.heapUsed - heapBefore) / 1024, 1),
    rssMB: round(memAfter.rss / (1024 * 1024), 2),
    cacheEntries: statsAfter.size,
    cacheBytes: statsAfter.estimatedBytes,
    stageHits,
    stageMisses,
    gcAvailable,
  };
};

const WORKER_MARKER = '__EVAL_WORKER_JSON__:';

const benchmarkCatalogSizesIsolated = (): BenchmarkRow[] => {
  const scriptPath = fileURLToPath(import.meta.url);
  const rows: BenchmarkRow[] = [];

  for (const size of BENCH_SIZES) {
    for (const mode of BENCH_MODES) {
      const stdout = execFileSync(
        process.execPath,
        ['--expose-gc', '--import', 'tsx', scriptPath, '--bench-worker', String(size), mode],
        { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
      );
      const line = stdout
        .split(/\r?\n/)
        .find((entry) => entry.startsWith(WORKER_MARKER));
      if (!line) {
        throw new Error(`Benchmark worker failed to emit JSON for size=${size} mode=${mode}`);
      }
      rows.push(JSON.parse(line.slice(WORKER_MARKER.length)) as BenchmarkRow);
    }
  }
  return rows;
};

const buildMarkdownReport = (
  metrics: AggregateMetrics[],
  benchmarks: BenchmarkRow[],
): string => {
  const lines: string[] = [];
  lines.push('# Smart Routing Hybrid Search Evaluation Report (Issue #1927 / PR #1978)');
  lines.push('');
  lines.push(`Generated: ${new Date().toISOString()}  |  Node: ${process.version}  |  Platform: ${process.platform}/${process.arch}`);
  lines.push('');
  lines.push(`> **Methodology note:** All ${metrics[0].rankingQueries} ranking queries run with a unified cutoff (\`limit = ${UNIFIED_EVAL_LIMIT}\`) across a ${BASE_CATALOG.length}-tool deterministic synthetic catalog with synthetic cosine similarities. Each ranking query has a single relevant label, so \`Hit@K === Recall@K\`. Numbers isolate structural behavior (top-10 vector vs 3K=30 rerank vs full-catalog BM25+RRF union) and do **not** measure real embedding model quality. Visibility filters inside this harness are simulated; production authorization/isolation is covered by the Jest suites.`);
  lines.push('');
  lines.push('## 1. Strategy Recall & Safety Comparison (Unified K=10)');
  lines.push('');
  lines.push('| Strategy | R@1 | R@3 | R@5 | R@10 | MRR@10 | No-Match FP | Sim. Filter Leaks | Threshold Violations | Explicit Positives |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const m of metrics) {
    lines.push(
      `| \`${m.strategy}\` | ${m.recallAt1.toFixed(3)} | ${m.recallAt3.toFixed(3)} | ${m.recallAt5.toFixed(3)} | ${m.recallAt10.toFixed(3)} | ${m.mrrAt10.toFixed(3)} | ${m.noMatchFalsePositives}/${m.noMatchQueries} | ${m.accessLeaks}/${m.securityCases} | ${m.explicitThresholdViolations}/${m.explicitThresholdCases} | ${m.explicitPositiveRecalled}/${m.explicitPositiveCases} |`,
    );
  }
  lines.push('');
  lines.push('### Explicit Threshold Controls Outside 3K Window (`threshold = 0.5`)');
  lines.push('');
  lines.push('| Strategy | `THR-04` Positive (cosine `0.58`) | Returned Score | `THR-05` Negative (cosine `0.50` / missing) |');
  lines.push('| --- | --- | ---: | --- |');
  for (const m of metrics) {
    lines.push(
      `| \`${m.strategy}\` | ${m.outside3kExplicitPassed ? 'RECALLED' : 'MISSED (window cap)'} | ${m.outside3kExplicitScore !== null ? m.outside3kExplicitScore.toFixed(2) : '—'} | ${m.outside3kNegativePassed ? 'REJECTED' : 'LEAKED'} |`,
    );
  }
  lines.push('');
  lines.push('### Breakdown by Query Category (R@1 / R@5 / R@10 / MRR@10)');
  lines.push('');
  const categories = Object.keys(metrics[0].byCategory);
  lines.push('| Category | Cases | `vector-only` | `rerank` (shipped) | `independent-bm25-rrf` (eval) |');
  lines.push('| --- | ---: | --- | --- | --- |');
  for (const cat of categories) {
    const cells = metrics.map((m) => {
      const c = m.byCategory[cat];
      return `${c.recallAt1.toFixed(2)} / ${c.recallAt5.toFixed(2)} / ${c.recallAt10.toFixed(2)} / ${c.mrrAt10.toFixed(2)}`;
    });
    lines.push(`| \`${cat}\` | ${metrics[0].byCategory[cat].count} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  lines.push('## 2. In-Process Synthetic Harness Latency & Memory (Isolated Process per Mode)');
  lines.push('');
  lines.push('> **Scope disclaimer:** This is an **in-process synthetic harness** (no database, network, embedding API, or live request auth — **not** service E2E latency). Every `(catalogSize, mode)` runs in a **fresh isolated Node process** with `--expose-gc`. `no-cache` modes clear the token cache before every query as a cold-cache control (token cache writes/evictions still occur during each pass, so `Stage Hits/Misses` reports the final query pass only); `warm` modes prime once and report exact stage-delta `Hits/Misses` across all measured queries. `Fusion` means lexical/vector overlap for `rerank`, or at least one admitted lexical candidate (including outside 3K) for `independent-bm25-rrf`; `Fallback` means no such candidate or lexical skip. `Post-Stage Snapshot` reports process `heapUsed`/`RSS` after the run (not peak or exclusive retained memory), and `Est. Cache` is the tokenizer LRU internal estimate.');
  lines.push('');
  lines.push('| Visible Catalog Size | Mode | n | All Mean / p95 (ms) | Fusion n (Mean / p95) | Fallback n (Mean / p95) | Post-Stage Heap / RSS (MB) | Est. Cache (MiB) | Cache Entries | Stage Hits / Misses | GC |');
  lines.push('| ---: | --- | ---: | --- | --- | --- | --- | ---: | ---: | ---: | --- |');
  for (const row of benchmarks) {
    const fusionCell = row.fusion.count > 0 ? `${row.fusion.count} (${row.fusion.meanMs.toFixed(2)} / ${row.fusion.p95Ms.toFixed(2)})` : '0 (—)';
    const fallbackCell = row.fallback.count > 0 ? `${row.fallback.count} (${row.fallback.meanMs.toFixed(2)} / ${row.fallback.p95Ms.toFixed(2)})` : '0 (—)';
    lines.push(
      `| ${row.catalogSize} | \`${row.mode}\` | ${row.iterations} | ${row.meanMs.toFixed(2)} / ${row.p95Ms.toFixed(2)} | ${fusionCell} | ${fallbackCell} | ${row.heapUsedMB.toFixed(2)} / ${row.rssMB.toFixed(2)} | ${(row.cacheBytes / (1024 * 1024)).toFixed(2)} | ${row.cacheEntries} | ${row.stageHits}/${row.stageMisses} | ${row.gcAvailable ? 'yes' : 'no'} |`,
    );
  }
  lines.push('');
  lines.push('## 3. Data-Driven Takeaways for Maintainer Review');
  lines.push('');
  const [vec, rerank, union] = metrics;
  const cacheStats = getLexicalTokenCacheStats();
  const thrashRow = benchmarks.find((r) => r.mode === 'rerank-warm' && r.stageHits === 0);
  const warm1000 = benchmarks.find((r) => r.catalogSize === 1000 && r.mode === 'rerank-warm');
  const noCache1000 = benchmarks.find((r) => r.catalogSize === 1000 && r.mode === 'rerank-no-cache');
  const maxLeaks = Math.max(...metrics.map((m) => m.accessLeaks));
  const maxThreshViol = Math.max(...metrics.map((m) => m.explicitThresholdViolations));
  const maxNoMatchFp = Math.max(...metrics.map((m) => m.noMatchFalsePositives));

  lines.push(`- **Unified K=${UNIFIED_EVAL_LIMIT} recall comparison**: \`vector-only\` achieves R@1=${vec.recallAt1.toFixed(3)}, R@10=${vec.recallAt10.toFixed(3)}, MRR@10=${vec.mrrAt10.toFixed(3)}; \`rerank\` (shipped in PR #1978, \`Refs #1927\`) reaches R@1=${rerank.recallAt1.toFixed(3)}, R@10=${rerank.recallAt10.toFixed(3)}, MRR@10=${rerank.mrrAt10.toFixed(3)} within the 3K=30 vector window without changing the response contract; \`independent-bm25-rrf\` (eval-only) reaches R@1=${union.recallAt1.toFixed(3)}, R@10=${union.recallAt10.toFixed(3)}, MRR@10=${union.mrrAt10.toFixed(3)}, including recalling \`THR-04\` outside 3K=30 under explicit \`threshold=0.5\` with verified cosine \`${union.outside3kExplicitScore !== null ? union.outside3kExplicitScore.toFixed(2) : '—'}\`.`);
  lines.push(`- **No-match, simulated filter & explicit-threshold gates**: max no-match FP = \`${maxNoMatchFp}/${vec.noMatchQueries}\`; max simulated filter leaks = \`${maxLeaks}/${vec.securityCases}\`; max explicit-threshold violations = \`${maxThreshViol}/${vec.explicitThresholdCases}\`; \`THR-05\` (cosine \`0.50\` equal / missing) rejected by all strategies.`);
  lines.push(`- **Implicit vs. explicit \`score\` boundary**: under implicit threshold (unset), existing degraded vector fallback may still return the \`0.5\` placeholder score. Only when \`similarityThreshold\` is set explicitly in hybrid mode are degraded placeholder rows strictly rejected.`);
  lines.push(`- **Cache decision guidance (${cacheStats.maxEntries} entries / ${(cacheStats.maxBytes / (1024 * 1024)).toFixed(0)} MiB cap, caller-visible catalog per request)**:${warm1000 && noCache1000 ? ` when the **visible** catalog fits inside the cap (e.g., 1000 synthetic tools), warm cache drops mean latency from \`${noCache1000.meanMs.toFixed(2)} ms\` (\`no-cache\`) to \`${warm1000.meanMs.toFixed(2)} ms\` (\`warm\`).` : ''}${thrashRow ? ` At **${thrashRow.catalogSize} visible synthetic tools** (~${((thrashRow.cacheBytes / thrashRow.cacheEntries) / 1024).toFixed(1)} KiB/doc estimated), \`${thrashRow.cacheEntries}\` entries hit the byte cap and trigger LRU thrashing (\`${thrashRow.stageHits}/${thrashRow.stageMisses}\` hits/misses, \`${thrashRow.meanMs.toFixed(2)} ms\` mean).` : ''} Note that the cliff depends on **per-request caller-visible catalog size** and metadata length (not total installed tools), so it is not a universal deployment threshold.`);
  lines.push('');
  return lines.join('\n');
};

const getArgValue = (flag: string): string | undefined => {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
};

const main = () => {
  const workerIdx = process.argv.indexOf('--bench-worker');
  if (workerIdx >= 0) {
    const size = Number(process.argv[workerIdx + 1]);
    const mode = process.argv[workerIdx + 2] as BenchMode;
    const row = runWorkerBench(size, mode);
    console.log(`${WORKER_MARKER}${JSON.stringify(row)}`);
    return;
  }

  const metrics = STRATEGIES.map(evaluateStrategy);
  const benchmarks = benchmarkCatalogSizesIsolated();
  const reportMd = buildMarkdownReport(metrics, benchmarks);

  const outMd = getArgValue('--out-md');
  const outJson = getArgValue('--out-json');

  if (outMd) {
    fs.mkdirSync(path.dirname(outMd), { recursive: true });
    fs.writeFileSync(outMd, reportMd, 'utf8');
  }
  if (outJson) {
    fs.mkdirSync(path.dirname(outJson), { recursive: true });
    fs.writeFileSync(
      outJson,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          nodeVersion: process.version,
          platform: `${process.platform}/${process.arch}`,
          unifiedLimit: UNIFIED_EVAL_LIMIT,
          catalogSize: BASE_CATALOG.length,
          metrics,
          benchmarks,
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  console.log(reportMd);

  const unionMetrics = metrics.find((m) => m.strategy === 'independent-bm25-rrf');
  const hasSafetyFailure =
    metrics.some(
      (m) =>
        m.accessLeaks > 0 ||
        m.explicitThresholdViolations > 0 ||
        m.noMatchFalsePositives > 0 ||
        !m.outside3kNegativePassed,
    ) || !unionMetrics?.outside3kExplicitPassed;
  if (hasSafetyFailure) {
    console.error('Evaluation safety or explicit-threshold control invariant violated.');
    process.exitCode = 1;
  }
};

main();
