# Hybrid Search Evaluation Harness

Standalone, dependency-free evaluation tooling for comparing the three retrieval strategies discussed in Issue #1927 / PR #1978 without shipping experiment code in `src/` or `dist/`.

## Strategies Compared

1. `vector-only`: tag-scoped vector search returning SQL top-K (`K = 10`).
2. `rerank`: expanded-window (`3K = 30`) reranking calling the production `scoreLexicalDocuments` and `fuseHybridCandidates` functions directly, then returning top-10.
3. `independent-bm25-rrf`: experiment-only independent BM25 + RRF union over the caller-visible catalog, returning top-10. When no explicit `similarityThreshold` is configured, lexical-only hits are returned with `matchSource: "lexical"` and `score` omitted. When a threshold is configured, every result must strictly exceed it using its cosine similarity.

## Run

```bash
node --expose-gc node_modules/tsx/dist/cli.mjs scripts/eval/hybrid-search/run-eval.ts
# Optional report output:
node --expose-gc node_modules/tsx/dist/cli.mjs scripts/eval/hybrid-search/run-eval.ts --out-md ./eval-report.md --out-json ./eval-report.json
```

## Boundaries & Limitations

- All ranking queries evaluate under a unified `limit = 10` cutoff across a deterministic synthetic catalog (with 32 neutral filler tools so targets sit cleanly inside `3K = 30` or outside `3K = 30`) and synthetic cosine similarities. Numbers isolate structural retrieval differences and do **not** measure real embedding model quality.
- Visibility filters inside `strategies.ts` are simulated for harness self-consistency; production authorization and isolation (including connected empty personal-credential servers and degraded explicit thresholds) are verified by the Jest suites.
- Latency and memory benchmarks time the same end-to-end `runStrategy` entry point across `vector-only`, `rerank-cold`, `rerank-warm`, `union-cold`, and `union-warm` for 50, 200, 500, 1000, and 2000 synthetic tools. Cache hits/misses are reported per stage rather than accumulated across modes.
