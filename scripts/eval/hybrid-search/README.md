# Hybrid Search Evaluation Harness

Standalone, dependency-free evaluation tooling for comparing the three retrieval strategies discussed in Issue #1927 / PR #1978 without shipping experiment code in `src/` or `dist/`.

## Strategies Compared

1. `vector-only`: tag-scoped vector search returning SQL top-K.
2. `rerank`: expanded-window (3K) reranking calling the production `scoreLexicalDocuments` and `fuseHybridCandidates` functions directly.
3. `independent-bm25-rrf`: experiment-only independent BM25 + RRF union over the caller-visible catalog. When no explicit `similarityThreshold` is configured, lexical-only hits are returned with `matchSource: "lexical"` and `score` omitted. When a threshold is configured, every result must strictly exceed it using its cosine similarity.

## Run

```bash
pnpm exec tsx scripts/eval/hybrid-search/run-eval.ts
# Optional report output:
pnpm exec tsx scripts/eval/hybrid-search/run-eval.ts --out-md ./eval-report.md --out-json ./eval-report.json
```

## Boundaries & Limitations

- Ranking metrics use a compact deterministic synthetic catalog (33 tools, 17 queries covering duplicate names, exact identifiers, unspaced CJK phrases, multilingual mixed queries, paraphrases, no-match probes, stale index rows #2016, denied route servers #2030, and explicit threshold gates) with synthetic cosine similarities to isolate structural retrieval differences. They do **not** measure real embedding model quality.
- Latency and memory measurements execute the real production `scoreLexicalDocuments` implementation across synthetic catalogs of 50, 200, 500, 1000, and 2000 tools for both cold-cache and warm-cache passes.
