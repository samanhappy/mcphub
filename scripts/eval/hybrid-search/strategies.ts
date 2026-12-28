import {
  fuseHybridCandidates,
  scoreLexicalDocuments,
} from '../../../src/services/hybridSearch.js';
import {
  toLexicalDocument,
  type EvalQueryCase,
  type EvalToolRecord,
} from './corpus.js';

export type StrategyName = 'vector-only' | 'rerank' | 'independent-bm25-rrf';
export type MatchSource = 'vector' | 'lexical' | 'both';

export interface StrategyHit {
  id: string;
  score?: number;
  matchSource?: MatchSource;
}

const HYBRID_WINDOW_MULTIPLIER = 3;
const RRF_K = 60;
const MAX_LIMIT = 100;

/**
 * Filter caller-visible catalog identically across all three strategies.
 * Enforces enabled, non-app-only, stale-row (#2016), route-denied (#2030),
 * policy deny, and explicit servers/tags filters.
 */
export const filterCallerVisibleCatalog = (
  catalog: readonly EvalToolRecord[],
  queryCase: EvalQueryCase,
): EvalToolRecord[] => {
  const scope = queryCase.scope;
  const serverFilter = scope?.servers?.length ? new Set(scope.servers) : null;
  const tagFilter = scope?.tags?.length
    ? new Set(scope.tags.map((tag) => tag.toLowerCase()))
    : null;
  const denyIds = scope?.denyIds?.length ? new Set(scope.denyIds) : null;
  const denyServers = scope?.denyServers?.length ? new Set(scope.denyServers) : null;

  return catalog.filter((tool) => {
    if (!tool.enabled) return false;
    if (tool.appOnly) return false;
    if (tool.routeDenied) return false;
    if (tool.hasToolList !== false && tool.staleInIndex) return false;
    if (denyServers?.has(tool.serverName)) return false;
    if (denyIds?.has(tool.id)) return false;
    const exposed = scope?.aliasMap?.[tool.serverName] ?? tool.exposedServerName;
    if (serverFilter && !serverFilter.has(exposed)) return false;
    if (tagFilter) {
      const effectiveTags = new Set(
        [...tool.serverTags, ...tool.toolTags].map((tag) => tag.toLowerCase()),
      );
      if (![...tagFilter].some((tag) => effectiveTags.has(tag))) return false;
    }
    return true;
  });
};

const getVectorCandidates = (
  visibleCatalog: readonly EvalToolRecord[],
  queryCase: EvalQueryCase,
  windowLimit: number,
): Array<{ id: string; score: number }> => {
  const visibleIds = new Set(visibleCatalog.map((tool) => tool.id));
  return Object.entries(queryCase.vectorScores)
    .filter(([id, score]) => visibleIds.has(id) && Number.isFinite(score) && score > queryCase.threshold)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, windowLimit)
    .map(([id, score]) => ({ id, score }));
};

/**
 * Experimental independent BM25 + RRF union kept strictly outside `src/`.
 * When `explicitThreshold` is false, lexical-only hits are returned with `score`
 * omitted and `matchSource: 'lexical'`. When true, every result must pass the
 * threshold using its actual query-to-tool cosine similarity.
 */
const fuseIndependentUnion = (
  vectorIds: readonly string[],
  lexicalHits: ReturnType<typeof scoreLexicalDocuments>['hits'],
  allowLexicalOnly: boolean,
): Array<{ id: string; matchSource: MatchSource }> => {
  const vectorRank = new Map(vectorIds.map((id, idx) => [id, idx + 1]));
  const lexicalRank = new Map(lexicalHits.map((hit, idx) => [hit.id, idx + 1]));
  const exactIds = new Set(
    lexicalHits.filter((hit) => hit.exactVisibleNameMatch).map((hit) => hit.id),
  );
  const candidateIds = new Set<string>(vectorIds);
  if (allowLexicalOnly) {
    for (const hit of lexicalHits) {
      candidateIds.add(hit.id);
    }
  }

  return [...candidateIds]
    .map((id) => {
      const vRank = vectorRank.get(id);
      const lRank = lexicalRank.get(id);
      const matchSource: MatchSource = vRank && lRank ? 'both' : vRank ? 'vector' : 'lexical';
      const rrfScore = (vRank ? 1 / (RRF_K + vRank) : 0) + (lRank ? 1 / (RRF_K + lRank) : 0);
      return { id, matchSource, rrfScore, exact: exactIds.has(id) };
    })
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.rrfScore - a.rrfScore || a.id.localeCompare(b.id))
    .map(({ id, matchSource }) => ({ id, matchSource }));
};

export const runStrategy = (
  strategy: StrategyName,
  catalog: readonly EvalToolRecord[],
  queryCase: EvalQueryCase,
): StrategyHit[] => {
  const visible = filterCallerVisibleCatalog(catalog, queryCase);
  const limit = Math.min(Math.max(queryCase.limit, 1), MAX_LIMIT);

  if (strategy === 'vector-only') {
    return getVectorCandidates(visible, queryCase, limit).map(({ id, score }) => ({ id, score }));
  }

  const windowSize = Math.min(MAX_LIMIT, limit * HYBRID_WINDOW_MULTIPLIER);
  const vectorHits = getVectorCandidates(visible, queryCase, windowSize);
  const vectorScoreById = new Map(vectorHits.map((hit) => [hit.id, hit.score]));
  const documents = visible.map(toLexicalDocument);

  if (strategy === 'rerank') {
    if (vectorHits.length === 0) return [];
    const lexical = scoreLexicalDocuments(queryCase.query, documents);
    if (lexical.skipped || !lexical.hits.some((hit) => vectorScoreById.has(hit.id))) {
      return vectorHits.slice(0, limit).map(({ id, score }) => ({ id, score }));
    }
    const fused = fuseHybridCandidates({
      vectorIds: vectorHits.map((hit) => hit.id),
      lexicalHits: lexical.hits,
    });
    return fused.slice(0, limit).map(({ id }) => ({ id, score: vectorScoreById.get(id)! }));
  }

  // independent-bm25-rrf (experiment-only)
  const lexical = scoreLexicalDocuments(queryCase.query, documents);
  if (lexical.skipped) {
    return vectorHits.slice(0, limit).map(({ id, score }) => ({
      id,
      score,
      matchSource: 'vector',
    }));
  }
  const allowLexicalOnly = !queryCase.explicitThreshold;
  const fused = fuseIndependentUnion(
    vectorHits.map((hit) => hit.id),
    lexical.hits,
    allowLexicalOnly,
  );
  return fused.slice(0, limit).map(({ id, matchSource }) => {
    const score = vectorScoreById.get(id);
    return matchSource === 'lexical' || score === undefined
      ? { id, matchSource }
      : { id, score, matchSource };
  });
};
