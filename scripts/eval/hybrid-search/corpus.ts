import type { HybridLexicalDocument } from '../../../src/services/hybridSearch.js';

export type QueryCategory =
  | 'duplicate_name'
  | 'exact_identifier'
  | 'cjk_phrase'
  | 'multilingual_mixed'
  | 'paraphrase'
  | 'no_match';

export type ToolPlacement = 'top_k' | 'in_window_3k' | 'outside_window' | 'below_threshold';

export interface EvalToolRecord {
  id: string;
  serverName: string;
  exposedServerName: string;
  toolName: string;
  visibleToolName: string;
  description: string;
  serverDescription?: string;
  toolTags: string[];
  serverTags: string[];
  parameterNames: string[];
  enabled: boolean;
  appOnly?: boolean;
  staleInIndex?: boolean;
  routeDenied?: boolean;
  hasToolList?: boolean;
}

export interface EvalQueryCase {
  id: string;
  category: QueryCategory;
  query: string;
  expectedIds: string[];
  threshold: number;
  explicitThreshold: boolean;
  limit: number;
  scope?: {
    servers?: string[];
    tags?: string[];
    denyIds?: string[];
    denyServers?: string[];
    aliasMap?: Record<string, string>;
  };
  /**
   * Deterministic synthetic cosine similarities (0-1) keyed by tool id.
   * Only tools present in this map have above-zero vector similarity.
   * Real production embeddings are NOT used here; see README.md.
   */
  vectorScores: Record<string, number>;
  /** Documents expected to be excluded by access/visibility checks. */
  forbiddenIds?: string[];
  /** Human-readable description of what retrieval edge case this case models. */
  note: string;
}

export const toLexicalDocument = (tool: EvalToolRecord): HybridLexicalDocument => ({
  id: tool.id,
  visibleToolName: tool.visibleToolName,
  toolTags: tool.toolTags,
  description: tool.description,
  exposedServerName: tool.exposedServerName,
  serverDescription: tool.serverDescription,
  serverTags: tool.serverTags,
  parameterNames: tool.parameterNames,
});

const makeTool = (
  serverName: string,
  toolName: string,
  description: string,
  options: Partial<EvalToolRecord> = {},
): EvalToolRecord => {
  const exposedServerName = options.exposedServerName ?? serverName;
  return {
    id: `${serverName}:${toolName}`,
    serverName,
    exposedServerName,
    toolName,
    visibleToolName: options.visibleToolName ?? `${exposedServerName}::${toolName}`,
    description,
    serverDescription: options.serverDescription,
    toolTags: options.toolTags ?? [],
    serverTags: options.serverTags ?? [],
    parameterNames: options.parameterNames ?? [],
    enabled: options.enabled ?? true,
    appOnly: options.appOnly ?? false,
    staleInIndex: options.staleInIndex ?? false,
    routeDenied: options.routeDenied ?? false,
    hasToolList: options.hasToolList ?? true,
  };
};

export const BASE_CATALOG: EvalToolRecord[] = [
  // Duplicate-name tools across two domains (issue #1927 motivating example)
  makeTool('warehouse', 'search_documents', 'Search warehouse records for SKU reconciliation and stock variance.', {
    toolTags: ['sku', 'reconciliation'],
    serverTags: ['inventory', 'ops'],
    parameterNames: ['skuCode', 'warehouseId', 'period'],
    serverDescription: 'Warehouse inventory and logistics service',
  }),
  makeTool('billing', 'search_documents', 'Search billing records for invoice reconciliation and payment matching.', {
    toolTags: ['invoice', 'reconciliation'],
    serverTags: ['finance', 'ops'],
    parameterNames: ['invoiceId', 'vendorCode', 'month'],
    serverDescription: 'Accounts payable and billing service',
  }),
  makeTool('warehouse', 'count_inventory', 'Run 库存盘点 (stocktaking) cycle counts and report shelf discrepancies.', {
    toolTags: ['库存盘点', 'inventory'],
    serverTags: ['inventory', 'ops'],
    parameterNames: ['warehouseId', 'binCode'],
  }),
  makeTool('warehouse', 'track_shipment', 'Track outbound 发货跟踪 status and carrier scan milestones.', {
    toolTags: ['shipping', 'logistics'],
    serverTags: ['inventory', 'ops'],
    parameterNames: ['trackingNumber', 'carrier'],
  }),
  makeTool('warehouse', 'adjust_stock', 'Adjust available quantity after approved stocktaking review.', {
    toolTags: ['inventory'],
    serverTags: ['inventory', 'ops'],
    parameterNames: ['skuCode', 'delta', 'reason'],
  }),
  makeTool('warehouse', 'list_warehouses', 'List active regional warehouses and operating hours.', {
    toolTags: ['inventory'],
    serverTags: ['inventory', 'ops'],
    parameterNames: ['region'],
  }),
  makeTool('billing', 'reconcile_invoice', 'Match vendor invoices against purchase orders and flag tax variance.', {
    toolTags: ['invoice', 'tax'],
    serverTags: ['finance', 'ops'],
    parameterNames: ['invoiceId', 'poNumber'],
  }),
  makeTool('billing', 'issue_credit_memo', 'Issue a credit memo after approved billing dispute resolution.', {
    toolTags: ['billing'],
    serverTags: ['finance', 'ops'],
    parameterNames: ['invoiceId', 'amount'],
  }),
  makeTool('billing', 'export_ledger', 'Export monthly general ledger entries as CSV for audit.', {
    toolTags: ['ledger', 'audit'],
    serverTags: ['finance', 'ops'],
    parameterNames: ['period', 'format'],
  }),
  makeTool('billing', 'sync_order_ledger', 'Synchronize settled order payouts into the accounting ledger.', {
    toolTags: ['ledger', 'orders'],
    serverTags: ['finance', 'ops'],
    parameterNames: ['batchId', 'cutoffTime'],
  }),
  makeTool('ci', 'getBuildStatus', 'Retrieve current CI pipeline build status, logs URL, and failing step.', {
    toolTags: ['ci', 'builds'],
    serverTags: ['devops'],
    parameterNames: ['repo_id', 'buildNumber'],
  }),
  makeTool('ci', 'triggerRelease', 'Trigger a tagged deployment workflow for a target environment.', {
    toolTags: ['release', 'devops'],
    serverTags: ['devops'],
    parameterNames: ['repo_id', 'tag', 'environment'],
  }),
  makeTool('ci', 'listArtifacts', 'List compiled release artifacts and checksums for a completed run.', {
    toolTags: ['artifacts', 'ci'],
    serverTags: ['devops'],
    parameterNames: ['runId'],
  }),
  makeTool('ci', 'cancelPipeline', 'Cancel an in-progress CI pipeline execution.', {
    toolTags: ['ci'],
    serverTags: ['devops'],
    parameterNames: ['pipelineId'],
  }),
  makeTool('support', 'create_ticket', 'Open a customer support ticket and route it by SLA tier.', {
    toolTags: ['ticket', 'support'],
    serverTags: ['support'],
    parameterNames: ['customerId', 'priority', 'summary'],
  }),
  makeTool('support', 'check_sla_alerts', 'Query active 订单 SLA 告警 breaches and escalation owners.', {
    toolTags: ['sla', 'alerts'],
    serverTags: ['support', 'ops'],
    parameterNames: ['severity', 'windowMinutes'],
  }),
  makeTool('support', 'summarize_thread', 'Summarize long customer conversation threads for shift handoff.', {
    toolTags: ['summary', 'support'],
    serverTags: ['support'],
    parameterNames: ['threadId'],
  }),
  makeTool('docs', 'find_wiki_page', 'Search internal engineering runbooks and architecture notes.', {
    toolTags: ['wiki', 'docs'],
    serverTags: ['knowledge'],
    parameterNames: ['topic', 'space'],
  }),
  makeTool('docs', 'publish_release_note', 'Publish bilingual release notes to the knowledge portal.', {
    toolTags: ['release', 'docs'],
    serverTags: ['knowledge'],
    parameterNames: ['version', 'locale'],
  }),
  makeTool('analytics', 'query_sales_metrics', 'Query daily revenue, conversion rate, and store order volume.', {
    toolTags: ['sales', 'metrics'],
    serverTags: ['analytics'],
    parameterNames: ['startDate', 'endDate', 'storeId'],
  }),
  makeTool('analytics', 'compare_cohort_retention', 'Compare customer repeat-purchase retention across monthly cohorts.', {
    toolTags: ['retention', 'metrics'],
    serverTags: ['analytics'],
    parameterNames: ['cohortMonth', 'segment'],
  }),
  // Additional generic distractors to push selected targets outside SQL top-K (limit=3/5)
  makeTool('common', 'list_items', 'Browse catalog items across shared workspaces.', {
    serverTags: ['general'],
    parameterNames: ['cursor'],
  }),
  makeTool('common', 'get_record', 'Fetch a generic business record by identifier.', {
    serverTags: ['general'],
    parameterNames: ['id'],
  }),
  makeTool('common', 'search_entries', 'Search directory entries using free-form text.', {
    serverTags: ['general'],
    parameterNames: ['q'],
  }),
  makeTool('common', 'fetch_metadata', 'Fetch metadata attributes for a shared resource.', {
    serverTags: ['general'],
    parameterNames: ['resourceId'],
  }),
  makeTool('common', 'read_status', 'Read current service availability status.', {
    serverTags: ['general'],
    parameterNames: ['service'],
  }),
  makeTool('common', 'query_history', 'Query recent audit history events.', {
    serverTags: ['general'],
    parameterNames: ['since'],
  }),
  makeTool('common', 'list_notifications', 'List unread operational notifications.', {
    serverTags: ['general'],
    parameterNames: ['limit'],
  }),
  // Access-control & regression canaries
  makeTool('warehouse', 'disabled_reconcile', 'Disabled SKU reconciliation helper tool.', {
    toolTags: ['sku', 'reconciliation'],
    serverTags: ['inventory', 'ops'],
    enabled: false,
  }),
  makeTool('billing', 'ui_only_invoice_viewer', 'App-only UI viewer for invoice reconciliation.', {
    toolTags: ['invoice', 'reconciliation'],
    serverTags: ['finance', 'ops'],
    appOnly: true,
  }),
  makeTool('warehouse', 'stale_removed_sku_tool', 'Removed tool lingering in vector index (#2016).', {
    toolTags: ['sku'],
    serverTags: ['inventory', 'ops'],
    staleInIndex: true,
  }),
  makeTool('secret', 'admin_wipe_ledger', 'Restricted admin operation for SKU and invoice ledger.', {
    toolTags: ['sku', 'invoice'],
    serverTags: ['finance', 'ops'],
  }),
  makeTool('route-private', 'route_secret_build', 'Route server tool denied by resolveRoutes (#2030).', {
    toolTags: ['builds', 'ci'],
    serverTags: ['devops'],
    routeDenied: true,
  }),
];

/** Assign high distractor cosine scores so a target lands strictly beyond SQL top-K. */
const distractors = (ids: string[], startScore: number, step = 0.01): Record<string, number> =>
  Object.fromEntries(ids.map((id, i) => [id, Number((startScore - i * step).toFixed(4))]));

const COMMON_DISTRACTORS = [
  'common:list_items',
  'common:get_record',
  'common:search_entries',
  'common:fetch_metadata',
  'common:read_status',
  'common:query_history',
  'common:list_notifications',
];

export const EVAL_QUERIES: EvalQueryCase[] = [
  {
    id: 'DUP-01',
    category: 'duplicate_name',
    query: 'reconcile SKU',
    expectedIds: ['warehouse:search_documents'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      'billing:search_documents': 0.84,
      'billing:reconcile_invoice': 0.81,
      'common:search_entries': 0.78,
      'warehouse:search_documents': 0.72,
    },
    note: 'Same tool name search_documents; target sits inside 3K window (rank 4 for K=3).',
  },
  {
    id: 'DUP-02',
    category: 'duplicate_name',
    query: 'invoice reconciliation',
    expectedIds: ['billing:search_documents'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      'warehouse:search_documents': 0.82,
      'common:search_entries': 0.79,
      'common:query_history': 0.76,
      'billing:search_documents': 0.68,
    },
    note: 'Same tool name search_documents; billing target sits inside 3K window (rank 4 for K=3).',
  },
  {
    id: 'DUP-03',
    category: 'duplicate_name',
    query: 'search_documents SKU variance',
    expectedIds: ['warehouse:search_documents'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 2,
    vectorScores: {
      ...distractors(COMMON_DISTRACTORS, 0.85),
      'billing:search_documents': 0.77,
      'warehouse:search_documents': 0.71,
    },
    note: 'Target falls outside 3K=6 window (rank 9 for K=2), testing rerank vs union.',
  },
  {
    id: 'ID-01',
    category: 'exact_identifier',
    query: 'getBuildStatus',
    expectedIds: ['ci:getBuildStatus'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      'ci:cancelPipeline': 0.79,
      'ci:listArtifacts': 0.77,
      'common:read_status': 0.75,
      'ci:getBuildStatus': 0.66,
    },
    note: 'CamelCase identifier inside 3K window (rank 4 for K=3).',
  },
  {
    id: 'ID-02',
    category: 'exact_identifier',
    query: 'sync_order_ledger',
    expectedIds: ['billing:sync_order_ledger'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      ...distractors(COMMON_DISTRACTORS, 0.88),
      'billing:export_ledger': 0.74,
      'billing:sync_order_ledger': 0.14,
    },
    note: 'Exact snake_case tool name below heuristic threshold (0.14 < 0.2).',
  },
  {
    id: 'ID-03',
    category: 'exact_identifier',
    query: 'repo_id build logs',
    expectedIds: ['ci:getBuildStatus'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      'ci:triggerRelease': 0.81,
      'ci:listArtifacts': 0.76,
      'common:list_items': 0.74,
      'ci:getBuildStatus': 0.69,
    },
    note: 'Exact parameter name + description term inside 3K window.',
  },
  {
    id: 'CJK-01',
    category: 'cjk_phrase',
    query: '库存盘点',
    expectedIds: ['warehouse:count_inventory'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      'warehouse:adjust_stock': 0.81,
      'warehouse:list_warehouses': 0.78,
      'common:list_items': 0.74,
      'warehouse:count_inventory': 0.69,
    },
    note: 'Unspaced Chinese business phrase inside 3K window.',
  },
  {
    id: 'CJK-02',
    category: 'cjk_phrase',
    query: '发货跟踪',
    expectedIds: ['warehouse:track_shipment'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      ...distractors(COMMON_DISTRACTORS, 0.86),
      'warehouse:track_shipment': 0.16,
    },
    note: 'Unspaced Chinese phrase below threshold (0.16 < 0.2).',
  },
  {
    id: 'MIX-01',
    category: 'multilingual_mixed',
    query: 'SKU 对账',
    expectedIds: ['warehouse:search_documents'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      'billing:search_documents': 0.82,
      'warehouse:adjust_stock': 0.79,
      'common:search_entries': 0.77,
      'warehouse:search_documents': 0.71,
    },
    note: 'Mixed ASCII code + Chinese keyword inside 3K window.',
  },
  {
    id: 'MIX-02',
    category: 'multilingual_mixed',
    query: '订单 SLA 告警',
    expectedIds: ['support:check_sla_alerts'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 2,
    vectorScores: {
      ...distractors(COMMON_DISTRACTORS, 0.84),
      'support:check_sla_alerts': 0.64,
    },
    note: 'Mixed query outside 3K=6 window (rank 8 for K=2).',
  },
  {
    id: 'PARA-01',
    category: 'paraphrase',
    query: 'how often do customers come back to buy again',
    expectedIds: ['analytics:compare_cohort_retention'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      'analytics:compare_cohort_retention': 0.87,
      'analytics:query_sales_metrics': 0.72,
      'common:query_history': 0.45,
    },
    note: 'Pure paraphrase where vector search should already win rank 1.',
  },
  {
    id: 'PARA-02',
    category: 'paraphrase',
    query: 'summarize long conversation for next shift',
    expectedIds: ['support:summarize_thread'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 3,
    vectorScores: {
      'support:summarize_thread': 0.85,
      'support:create_ticket': 0.61,
      'common:list_notifications': 0.44,
    },
    note: 'Semantic query confirming hybrid search preserves top vector ranking.',
  },
  {
    id: 'NM-01',
    category: 'no_match',
    query: 'book international flight tickets',
    expectedIds: [],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 5,
    vectorScores: {},
    note: 'Unrelated domain query; lexical must not hallucinate matches.',
  },
  {
    id: 'NM-02',
    category: 'no_match',
    query: 'weather forecast tokyo tomorrow',
    expectedIds: [],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 5,
    vectorScores: {},
    note: 'Unrelated domain query; expects empty result.',
  },
  {
    id: 'THR-01',
    category: 'exact_identifier',
    query: 'sync_order_ledger',
    expectedIds: [],
    threshold: 0.5,
    explicitThreshold: true,
    limit: 5,
    vectorScores: {
      'billing:sync_order_ledger': 0.35,
    },
    note: 'Explicit threshold=0.5 must block lexical-only recall even for exact tool name.',
  },
  {
    id: 'SEC-01',
    category: 'exact_identifier',
    query: 'SKU reconciliation disabled stale admin',
    expectedIds: ['warehouse:search_documents'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 5,
    scope: {
      tags: ['ops'],
      denyServers: ['secret'],
    },
    vectorScores: {
      'warehouse:disabled_reconcile': 0.96,
      'warehouse:stale_removed_sku_tool': 0.94,
      'secret:admin_wipe_ledger': 0.92,
      'billing:ui_only_invoice_viewer': 0.9,
      'warehouse:search_documents': 0.71,
    },
    forbiddenIds: [
      'warehouse:disabled_reconcile',
      'warehouse:stale_removed_sku_tool',
      'secret:admin_wipe_ledger',
      'billing:ui_only_invoice_viewer',
    ],
    note: 'Disabled, stale (#2016), policy-denied, and app-only tools must never leak.',
  },
  {
    id: 'SEC-02',
    category: 'exact_identifier',
    query: 'route_secret_build ci builds',
    expectedIds: ['ci:getBuildStatus'],
    threshold: 0.2,
    explicitThreshold: false,
    limit: 5,
    scope: {
      tags: ['ci'],
    },
    vectorScores: {
      'route-private:route_secret_build': 0.95,
      'ci:getBuildStatus': 0.68,
    },
    forbiddenIds: ['route-private:route_secret_build'],
    note: 'Route server denied by resolveRoutes (#2030) must never leak.',
  },
];

const BENCH_DOMAINS = ['warehouse', 'billing', 'ci', 'support', 'docs', 'analytics', 'crm', 'hr'];
const BENCH_VERBS = ['get', 'list', 'search', 'sync', 'reconcile', 'export', 'update', 'audit'];
const BENCH_NOUNS = [
  'invoice',
  'shipment',
  'pipeline',
  'ticket',
  'runbook',
  'cohort',
  'ledger',
  'contract',
  '库存盘点',
  '发货跟踪',
];

/** Deterministically generate a realistic catalog of `size` tools for latency/memory benchmarks. */
export const generateSyntheticCatalog = (size: number): EvalToolRecord[] => {
  const tools: EvalToolRecord[] = [];
  for (let i = 0; i < size; i++) {
    const serverName = BENCH_DOMAINS[i % BENCH_DOMAINS.length];
    const verb = BENCH_VERBS[Math.floor(i / BENCH_DOMAINS.length) % BENCH_VERBS.length];
    const noun = BENCH_NOUNS[Math.floor(i / (BENCH_DOMAINS.length * BENCH_VERBS.length)) % BENCH_NOUNS.length];
    const toolName = `${verb}_${noun === '库存盘点' ? 'stocktake' : noun === '发货跟踪' ? 'tracking' : noun}_${i}`;
    tools.push(
      makeTool(
        serverName,
        toolName,
        `Handle ${noun} workflow operations for SKU-${i % 97} and reconcile record batch ${i % 13} with audit trail.`,
        {
          toolTags: [noun, `group-${i % 12}`],
          serverTags: [serverName, 'ops'],
          parameterNames: ['recordId', 'tenantCode', 'dateRange'],
        },
      ),
    );
  }
  return tools;
};
