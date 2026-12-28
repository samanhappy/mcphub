# Hybrid Search Evaluation Harness

Standalone, dependency-free evaluation tooling for comparing the three retrieval strategies discussed in Issue #1927 / PR #1978 without shipping experiment code in `src/` or `dist/`.

## Strategies Compared

1. `vector-only`: tag-scoped vector search returning SQL top-K (`K = 10`).
2. `rerank`: expanded-window (`3K = 30`) reranking calling the production `scoreLexicalDocuments` and `fuseHybridCandidates` functions directly, then returning top-10.
3. `independent-bm25-rrf`: experiment-only independent BM25 + RRF union over the caller-visible catalog, returning top-10. When no explicit `similarityThreshold` is configured, lexical-only hits are returned with `matchSource: "lexical"` and `score` omitted. When a threshold is configured explicitly, every admitted candidate (including lexical hits outside the `3K = 30` vector window) must carry a finite verified cosine strictly greater than `threshold`.

## Run

```bash
node --expose-gc --import tsx scripts/eval/hybrid-search/run-eval.ts
# Optional report output:
node --expose-gc --import tsx scripts/eval/hybrid-search/run-eval.ts --out-md ./eval-report.md --out-json ./eval-report.json
```

## Boundaries & Limitations

- All ranking queries evaluate under a unified `limit = 10` cutoff across a deterministic synthetic catalog (single relevant label per ranking query, so `Hit@K === Recall@K`) and synthetic cosine similarities. Numbers isolate structural retrieval differences and do **not** measure real embedding model quality.
- Explicit threshold controls include both negative gates (`THR-01`, `THR-02`, `THR-05`) and positive recall cases inside (`THR-03`) and outside (`THR-04`, verified cosine `0.58 > 0.50`) the `3K = 30` vector window.
- Latency and memory benchmarks run as an **in-process synthetic harness** (no DB, network, embedding API, or live request auth — not service E2E). Each `(catalogSize, mode)` runs in a **fresh isolated Node process** with `--expose-gc` across `vector-only`, `rerank-no-cache`, `rerank-warm`, `union-no-cache`, and `union-warm`. `no-cache` clears the token cache before each query as a cold control (cache writes/evictions still run inside each pass; `Stage Hits/Misses` reflects the final pass only, while `warm` reports stage deltas). `Fusion` means lexical/vector overlap for `rerank`, or at least one admitted lexical candidate (including outside `3K`) for `independent-bm25-rrf`. Cache sizing refers to the **caller-visible catalog per request**, not total installed tools.
- `noMatchFalsePositives`, simulated filter leaks, explicit-threshold violations, and `THR-04` recall on `independent-bm25-rrf` are enforced as exit-code gates (`process.exitCode = 1` on failure).
