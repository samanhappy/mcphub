import fs from 'node:fs';
import path from 'node:path';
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
import { runStrategy, type StrategyName } from './strategies.js';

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
  byCategory: Record<string, { count: number; recallAt1: number; recallAt5: number; recallAt10: number; mrrAt10: number }>;
}

type BenchMode =
  | 'vector-only'
  | 'rerank-cold'
  | 'rerank-warm'
  | 'union-cold'
  | 'union-warm';

interface BenchmarkRow {
  catalogSize: number;
  mode: BenchMode;
  iterations: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  heapUsedMB: number;
  heapDeltaKB: number;
  rssMB: number;
  cacheEntries: number;
  cacheBytes: number;
  stageHits: number;
  stageMisses: number;
}

const STRATEGIES: StrategyName[] = ['vector-only', 'rerank', 'independent-bm25-rrf'];
const BENCH_SIZES = [50, 200, 500, 1000, 2000];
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

const maybeGc = () => {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === 'function') {
    gc();
  }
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
        (hit) => hit.score === undefined || !(hit.score > qc.threshold),
      );
      if (violated) explicitThresholdViolations += 1;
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
    byCategory: formattedCategories,
  };
};

const measureMode = (
  catalogSize: number,
  mode: BenchMode,
  strategy: StrategyName,
  cold: boolean,
  iterations: number,
  catalog: ReturnType<typeof generateSyntheticCatalog>,
  vectorScores: Record<string, number>,
): BenchmarkRow => {
  const queryCase = (query: string, idx: number) => ({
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
  if (!cold && strategy !== 'vector-only') {
    // Prime cache once before taking stage baseline counters.
    runStrategy(strategy, catalog, queryCase(BENCH_QUERIES[0], -1));
  }
  maybeGc();
  const statsBefore = getLexicalTokenCacheStats();
  const heapBefore = process.memoryUsage().heapUsed;
  const samples: number[] = [];

  for (let i = 0; i < iterations; i++) {
    if (cold && strategy !== 'vector-only') {
      clearLexicalTokenCache();
    }
    const q = queryCase(BENCH_QUERIES[i % BENCH_QUERIES.length], i);
    const start = performance.now();
    runStrategy(strategy, catalog, q);
    samples.push(performance.now() - start);
  }

  const memAfter = process.memoryUsage();
  const statsAfter = getLexicalTokenCacheStats();
  samples.sort((a, b) => a - b);

  // Cold clears the cache inside each iteration, so only the final iteration's counts remain.
  const stageHits = cold ? statsAfter.hits : statsAfter.hits - statsBefore.hits;
  const stageMisses = cold ? statsAfter.misses : statsAfter.misses - statsBefore.misses;

  return {
    catalogSize,
    mode,
    iterations,
    meanMs: round(samples.reduce((s, v) => s + v, 0) / samples.length, 2),
    p50Ms: round(percentile(samples, 50), 2),
    p95Ms: round(percentile(samples, 95), 2),
    p99Ms: round(percentile(samples, 99), 2),
    heapUsedMB: round(memAfter.heapUsed / (1024 * 1024), 2),
    heapDeltaKB: round((memAfter.heapUsed - heapBefore) / 1024, 1),
    rssMB: round(memAfter.rss / (1024 * 1024), 2),
    cacheEntries: statsAfter.size,
    cacheBytes: statsAfter.estimatedBytes,
    stageHits,
    stageMisses,
  };
};

const benchmarkCatalogSizes = (): BenchmarkRow[] => {
  const rows: BenchmarkRow[] = [];

  for (const size of BENCH_SIZES) {
    const catalog = generateSyntheticCatalog(size);
    const vectorScores = Object.fromEntries(
      catalog.slice(0, 30).map((tool, idx) => [tool.id, Number((0.9 - idx * 0.01).toFixed(4))]),
    );
    const warmIterations = size >= 1000 ? 10 : 20;
    const coldIterations = BENCH_QUERIES.length;

    rows.push(
      measureMode(size, 'vector-only', 'vector-only', false, warmIterations, catalog, vectorScores),
      measureMode(size, 'rerank-cold', 'rerank', true, coldIterations, catalog, vectorScores),
      measureMode(size, 'rerank-warm', 'rerank', false, warmIterations, catalog, vectorScores),
      measureMode(size, 'union-cold', 'independent-bm25-rrf', true, coldIterations, catalog, vectorScores),
      measureMode(size, 'union-warm', 'independent-bm25-rrf', false, warmIterations, catalog, vectorScores),
    );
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
  lines.push(`> **Methodology note:** All ${metrics[0].rankingQueries} ranking queries run with a unified cutoff (\`limit = ${UNIFIED_EVAL_LIMIT}\`) across a ${BASE_CATALOG.length}-tool deterministic synthetic catalog with synthetic cosine similarities. These ranking numbers isolate structural behavior (top-10 vector vs 3K=30 rerank vs full-catalog BM25+RRF union) and do **not** measure real embedding model quality. Visibility filters inside this harness are simulated; production authorization/isolation is covered by the Jest suites. Latency and memory rows time the full \`runStrategy\` call identically for all three strategies on the same Node.js process.`);
  lines.push('');
  lines.push('## 1. Strategy Recall & Safety Comparison (Unified K=10)');
  lines.push('');
  lines.push('| Strategy | R@1 | R@3 | R@5 | R@10 | MRR@10 | No-Match FP | Sim. Filter Leaks | Threshold Violations |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const m of metrics) {
    lines.push(
      `| \`${m.strategy}\` | ${m.recallAt1.toFixed(3)} | ${m.recallAt3.toFixed(3)} | ${m.recallAt5.toFixed(3)} | ${m.recallAt10.toFixed(3)} | ${m.mrrAt10.toFixed(3)} | ${m.noMatchFalsePositives}/${m.noMatchQueries} | ${m.accessLeaks}/${m.securityCases} | ${m.explicitThresholdViolations}/${m.explicitThresholdCases} |`,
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
  lines.push('## 2. End-to-End In-Process Latency & Memory Across Catalog Sizes');
  lines.push('');
  lines.push('> Each mode calls the same `runStrategy` entry point (visibility filter + candidate selection + scoring/fusion). Cold modes clear the token cache before every iteration (so `Stage Hits/Misses` reflects the final pass); warm modes clear once, prime once, and report exact stage-delta `Hits/Misses`. `Heap Delta (KB)` and `RSS (MB)` are measured in the same Node process and reflect GC variance.');
  lines.push('');
  lines.push('| Catalog Size | Mode | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Heap Used (MB) | Heap Delta (KB) | RSS (MB) | Cache Entries | Cache Est. (MB) | Stage Hits / Misses |');
  lines.push('| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of benchmarks) {
    lines.push(
      `| ${row.catalogSize} | \`${row.mode}\` | ${row.meanMs.toFixed(2)} | ${row.p50Ms.toFixed(2)} | ${row.p95Ms.toFixed(2)} | ${row.p99Ms.toFixed(2)} | ${row.heapUsedMB.toFixed(2)} | ${row.heapDeltaKB.toFixed(1)} | ${row.rssMB.toFixed(2)} | ${row.cacheEntries} | ${(row.cacheBytes / (1024 * 1024)).toFixed(2)} | ${row.stageHits}/${row.stageMisses} |`,
    );
  }
  lines.push('');
  lines.push('## 3. Data-Driven Takeaways for Maintainer Review');
  lines.push('');
  const [vec, rerank, union] = metrics;
  const cacheStats = getLexicalTokenCacheStats();
  const thrashRow = benchmarks.find((r) => r.mode === 'rerank-warm' && r.stageHits === 0);
  const maxLeaks = Math.max(...metrics.map((m) => m.accessLeaks));
  const maxThreshViol = Math.max(...metrics.map((m) => m.explicitThresholdViolations));
  const maxNoMatchFp = Math.max(...metrics.map((m) => m.noMatchFalsePositives));

  lines.push(`- **Unified K=${UNIFIED_EVAL_LIMIT} recall comparison**: \`vector-only\` achieves R@1=${vec.recallAt1.toFixed(3)}, R@10=${vec.recallAt10.toFixed(3)}, MRR@10=${vec.mrrAt10.toFixed(3)}; \`rerank\` (shipped in PR #1978, \`Refs #1927\`) improves to R@1=${rerank.recallAt1.toFixed(3)}, R@10=${rerank.recallAt10.toFixed(3)}, MRR@10=${rerank.mrrAt10.toFixed(3)} within the 3K=30 vector window without changing the response contract; \`independent-bm25-rrf\` (eval-only) reaches R@1=${union.recallAt1.toFixed(3)}, R@10=${union.recallAt10.toFixed(3)}, MRR@10=${union.mrrAt10.toFixed(3)} by recalling tools outside 3K=30 or below the heuristic threshold when no explicit \`similarityThreshold\` is set.`);
  lines.push(`- **No-match & explicit threshold gates (simulated)**: max no-match false positives across strategies = \`${maxNoMatchFp}/${vec.noMatchQueries}\` (2 empty-vector + 2 sub-threshold noise probes); max explicit-threshold violations = \`${maxThreshViol}/${vec.explicitThresholdCases}\` (\`0.5\` block, \`0\` strict gate, \`0.5\` pass).`);
  lines.push(`- **Simulated filter checks**: max forbidden hits leaked in this harness = \`${maxLeaks}/${vec.securityCases}\`. Production authorization/isolation (including connected empty personal-credential servers and degraded explicit thresholds) is enforced and tested in Jest, not proven by this synthetic script.`);
  lines.push(`- **Token cache trade-off (${cacheStats.maxEntries} entries / ${(cacheStats.maxBytes / (1024 * 1024)).toFixed(0)} MiB cap)**: compare \`vector-only\`, \`rerank-cold\`, and \`rerank-warm\` above.${thrashRow ? ` In this synthetic corpus (~${((thrashRow.cacheBytes / thrashRow.cacheEntries) / 1024).toFixed(1)} KiB/doc estimated), **${thrashRow.catalogSize} tools** exceeded the byte cap at ${thrashRow.cacheEntries} entries, causing LRU thrashing (\`${thrashRow.stageHits}/${thrashRow.stageMisses}\` stage hits/misses, ${thrashRow.meanMs.toFixed(2)} ms mean). The exact tool-count cliff depends on per-tool metadata size and is not a fixed threshold for every deployment.` : ''}`);
  lines.push('');
  return lines.join('\n');
};

const getArgValue = (flag: string): string | undefined => {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
};

const main = () => {
  const metrics = STRATEGIES.map(evaluateStrategy);
  const benchmarks = benchmarkCatalogSizes();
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

  const hasSafetyFailure = metrics.some(
    (m) => m.accessLeaks > 0 || m.explicitThresholdViolations > 0,
  );
  if (hasSafetyFailure) {
    console.error('Evaluation safety invariant violated.');
    process.exitCode = 1;
  }
};

main();
