# Smart routing regression data

All names and queries are synthetic. The catalog has 22 tools (including a disabled
and an app-only canary), 100 ranking queries, 12 no-match probes and 20 scope cases.

**`layer1-fixture.json` is for deterministic pipeline regression only.** Seed 1927
uses expected labels to plant score and threshold edge cases. These scores provide
no evidence of real retrieval accuracy. Scope tests also use permissive scores to
exercise filters independently of ranking.

From the repository root run
`pnpm exec jest --runInBand tests/services/smartRoutingService-hybridEval.test.ts`.
Default runs keep results in memory. Set `MCPHUB_HYBRID_EVAL_OUT_DIR` to a dedicated
directory for JSONL and summary output. V0/V1 compare vector windows, E1/E2 test
exact names, L1 tests BM25, and H1/H2/H3 test fusion without boost, reranking (A)
and union (B). Layer 1 also retains three lexical ablations.

For optional live replay, set `MCPHUB_HYBRID_EVAL_FIXTURE` to a Layer 2 JSON file
with `layer: 2`, `simulated: false` and the same `cases[id].query` and
`cases[id].tools[toolId].{toolSimilarity,serverSimilarity}` shape. Only the eight-way
comparison uses that snapshot. Other regression checks stay deterministic.
`embeddingCalls` counts simulated vector requests during replay, not provider calls.
