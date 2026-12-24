import {
  _setWordSegmenterForTest,
  clearLexicalTokenCache,
  fuseHybridCandidates,
  getLexicalTokenCacheStats,
  scoreLexicalDocuments,
  tokenizeQuery,
  tokenizeText,
  type HybridLexicalDocument,
  type LexicalSearchHit,
} from '../../src/services/hybridSearch.js';

function makeDoc(overrides: Partial<HybridLexicalDocument> & { id: string }): HybridLexicalDocument {
  return {
    visibleToolName: '',
    toolTags: [],
    description: '',
    exposedServerName: '',
    serverTags: [],
    parameterNames: [],
    ...overrides,
  };
}

describe('hybridSearch tokenizer', () => {
  it('preserves full identifiers and splits camelCase, acronyms, hyphens, underscores, and NFKC full-width chars', () => {
    expect(tokenizeText('getBuildStatus')).toEqual(['getbuildstatus', 'get', 'build', 'status']);
    expect(tokenizeText('get_build_status')).toEqual(['get_build_status', 'get', 'build', 'status']);
    expect(tokenizeText('SKU-42')).toEqual(['sku-42', 'sku', '42']);
    expect(tokenizeText('HTMLParser')).toEqual(['htmlparser', 'html', 'parser']);
    expect(tokenizeText('ＳＫＵ－４２　ｇｅｔＢｕｉｌｄＳｔａｔｕｓ')).toEqual([
      'sku-42',
      'sku',
      '42',
      'getbuildstatus',
      'get',
      'build',
      'status',
    ]);
  });

  it('segments CJK phrases with sliding bigrams and never crosses punctuation, spaces, digits, or ASCII', () => {
    const inventoryTokens = tokenizeText('库存盘点');
    expect(inventoryTokens).toEqual(expect.arrayContaining(['库存', '存盘', '盘点']));

    const trafficTokens = tokenizeText('客流画像');
    expect(trafficTokens).toEqual(expect.arrayContaining(['客流', '流画', '画像']));

    const cardTokens = tokenizeText('单店卡');
    expect(cardTokens).toEqual(expect.arrayContaining(['单店', '店卡']));

    const mixedTokens = tokenizeText('SKU 对账规则');
    expect(mixedTokens).toEqual(expect.arrayContaining(['sku', '对账', '账规', '规则']));

    // Bigrams must not bridge across separators, digits, or ASCII runs
    expect(tokenizeText('库存，盘点')).not.toContain('存盘');
    expect(tokenizeText('库存 盘点')).not.toContain('存盘');
    expect(tokenizeText('库存42盘点')).not.toContain('存盘');
    expect(tokenizeText('库存SKU盘点')).not.toContain('存盘');
  });

  it('supports ablation flags enableBigrams=false and enablePhrases=false and safely handles regex metacharacters in preservePhrases', () => {
    const withoutBigrams = tokenizeText('单店卡', { enableBigrams: false });
    expect(withoutBigrams).not.toContain('店卡');

    const withSpecialPhrases = tokenizeText('Build c++ library v1.0* now', {
      preservePhrases: ['c++', 'v1.0*', '([invalid-regex'],
    });
    expect(withSpecialPhrases).toContain('c++');
    expect(withSpecialPhrases).toContain('v1.0*');

    const disabledPhrases = tokenizeText('Build c++ library v1.0* now', {
      preservePhrases: ['c++', 'v1.0*'],
      enablePhrases: false,
    });
    expect(disabledPhrases).not.toContain('c++');
    expect(disabledPhrases).not.toContain('v1.0*');

    const cjkPhrase = tokenizeText('查询单店卡余额', {
      preservePhrases: ['单店卡'],
    });
    expect(cjkPhrase).toContain('单店卡');
  });

  it('handles surrogate pairs, emoji, whitespace/punctuation-only input, query deduplication, and natural doc repeats', () => {
    expect(tokenizeText('   \t\n  ')).toEqual([]);
    expect(tokenizeText('!@#$%^&*()_+-=[]{}|;:\'",.<>?/`~。，！？')).toEqual([]);
    expect(tokenizeText('🚀 👨‍👩‍👧‍👦 🔥')).toEqual([]);

    // Surrogate-pair CJK Extension B character (U+20000) does not crash or split surrogates
    const extBTokens = tokenizeText('🚀 𠀀库 SKU-42');
    expect(extBTokens).toContain('sku-42');
    expect(extBTokens).toContain('𠀀库');

    // tokenizeQuery deduplicates preserving first-seen order
    expect(tokenizeQuery('sku SKU getBuildStatus build sku')).toEqual([
      'sku',
      'getbuildstatus',
      'get',
      'build',
      'status',
    ]);

    // tokenizeText preserves natural repeated document occurrences for BM25 tf saturation
    expect(tokenizeText('sku sku x')).toEqual(['sku', 'sku', 'x']);

    // maxLength and maxTokens bounds (including maxTokens: 0)
    expect(tokenizeText('alpha beta gamma', { maxLength: 10 })).toEqual(['alpha', 'beta']);
    expect(tokenizeText('alpha beta gamma', { maxTokens: 2 })).toEqual(['alpha', 'beta']);
    expect(tokenizeText('alpha', { maxTokens: 0 })).toEqual([]);
    expect(tokenizeQuery('alpha alpha beta gamma', { maxTokens: 2 })).toEqual(['alpha', 'beta']);
    expect(tokenizeQuery('alpha', { maxTokens: 0 })).toEqual([]);
  });

  it('splits acronym boundaries without losing acronyms on long uppercase runs', () => {
    expect(tokenizeText('HTMLParser')).toEqual(['htmlparser', 'html', 'parser']);
    expect(tokenizeText('XMLHTTPRequest')).toEqual(['xmlhttprequest', 'xmlhttp', 'request']);
    expect(tokenizeText('getHTTPResponse')).toEqual(['gethttpresponse', 'get', 'http', 'response']);
    expect(tokenizeText('AIOps')).toEqual(['aiops', 'ai', 'ops']);
    expect(tokenizeText('HTML5Parser')).toEqual(['html5parser', 'html', '5', 'parser']);
    expect(tokenizeText('AAaBBb')).toEqual(['aaabbb', 'a', 'aa', 'b', 'bb']);
    expect(tokenizeText('A'.repeat(4000))).toEqual(['a'.repeat(4000)]);
  });
});

describe('scoreLexicalDocuments', () => {
  it('matches exact hand-computed BM25 in flat mode', () => {
    const docs: HybridLexicalDocument[] = [
      makeDoc({ id: 'srv:doc1', description: 'sku sku x' }),
      makeDoc({ id: 'srv:doc2', description: 'x x y' }),
      makeDoc({ id: 'srv:doc3', description: 'y y y' }),
    ];

    const result = scoreLexicalDocuments('sku', docs, { mode: 'flat' });
    const expectedScore = Math.log(8 / 3) * (4.4 / 3.2);

    expect(result.skipped).toBe(false);
    expect(result.skipReason).toBeUndefined();
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].id).toBe('srv:doc1');
    expect(result.hits[0].lexicalScore).toBeCloseTo(expectedScore, 6);
    expect(result.hits[0].matchedTerms).toEqual(['sku']);
  });

  it('applies field-weighted BM25 ordering (name/toolTags > description > server/inheritedTags > parameters) and skips empty fields', () => {
    const docs: HybridLexicalDocument[] = [
      makeDoc({ id: 'srv:param', parameterNames: ['reconciliation'] }),
      makeDoc({ id: 'srv:server', exposedServerName: 'reconciliation' }),
      makeDoc({ id: 'srv:desc', description: 'reconciliation' }),
      makeDoc({ id: 'srv:name', visibleToolName: 'reconciliation' }),
    ];

    const result = scoreLexicalDocuments('reconciliation', docs, { mode: 'fieldWeighted' });
    expect(result.hits.map((h) => h.id)).toEqual([
      'srv:name',
      'srv:desc',
      'srv:server',
      'srv:param',
    ]);

    // Verify empty fields do not dilute N/avgLen in fieldWeighted mode:
    // Adding documents with empty descriptions must not change the description-field BM25 of a single-description doc.
    const singleDesc = scoreLexicalDocuments(
      'sku',
      [makeDoc({ id: 's:1', description: 'sku alpha' })],
      { mode: 'fieldWeighted' },
    );
    const withEmptyDescPeers = scoreLexicalDocuments(
      'sku',
      [
        makeDoc({ id: 's:1', description: 'sku alpha' }),
        makeDoc({ id: 's:2', visibleToolName: 'other_tool', description: '' }),
        makeDoc({ id: 's:3', visibleToolName: 'another_tool', description: '' }),
      ],
      { mode: 'fieldWeighted' },
    );
    expect(withEmptyDescPeers.hits[0].lexicalScore).toBeCloseTo(
      singleDesc.hits[0].lexicalScore,
      10,
    );
  });

  it('keeps duplicate bare tool names distinct by id and blocks unique exactVisibleNameMatch', () => {
    const docs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'inventory:search_documents',
        visibleToolName: 'search_documents',
        description: 'Search warehouse documents',
        exposedServerName: 'inventory',
      }),
      makeDoc({
        id: 'billing:search_documents',
        visibleToolName: 'search_documents',
        description: 'Search billing documents',
        exposedServerName: 'billing',
      }),
    ];

    const result = scoreLexicalDocuments('search_documents', docs);
    expect(result.hits).toHaveLength(2);
    expect(result.hits.map((h) => h.id)).toEqual([
      'billing:search_documents',
      'inventory:search_documents',
    ]);
    expect(result.hits.every((h) => h.exactVisibleNameMatch === false)).toBe(true);

    // Qualified unique aliases do trigger exactVisibleNameMatch
    const aliasedDocs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'inventory:search_documents',
        visibleToolName: 'inventory__search_documents',
        description: 'Search warehouse documents',
        exposedServerName: 'inventory',
      }),
      makeDoc({
        id: 'billing:search_documents',
        visibleToolName: 'billing__search_documents',
        description: 'Search billing documents',
        exposedServerName: 'billing',
      }),
    ];
    const aliasedResult = scoreLexicalDocuments('inventory__search_documents', aliasedDocs);
    const matched = aliasedResult.hits.find((h) => h.id === 'inventory:search_documents');
    expect(matched?.exactVisibleNameMatch).toBe(true);
  });

  it('never tokenizes or matches internal id strings', () => {
    const docs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'secret-internal-cluster-99:raw_internal_endpoint',
        visibleToolName: 'public_widget',
        description: 'Friendly public description',
        exposedServerName: 'public-alias',
      }),
    ];

    expect(scoreLexicalDocuments('secret-internal-cluster-99', docs).hits).toEqual([]);
    expect(scoreLexicalDocuments('raw_internal_endpoint', docs).hits).toEqual([]);
  });

  it('skips the entire lexical pass on query or total work budget_exceeded while gracefully truncating single oversized docs', () => {
    const normalDocs: HybridLexicalDocument[] = [
      makeDoc({ id: 'srv:first', visibleToolName: 'getBuildStatus', description: 'build status' }),
      makeDoc({ id: 'srv:second', visibleToolName: 'huge_doc', description: 'alpha '.repeat(300) }),
    ];

    // Oversized query still aborts the whole pass
    const overQuery = scoreLexicalDocuments('getBuildStatus ' + 'x'.repeat(200), normalDocs, {
      maxQueryLength: 50,
    });
    expect(overQuery.skipped).toBe(true);
    expect(overQuery.skipReason).toBe('budget_exceeded');
    expect(overQuery.hits).toEqual([]);

    // Single oversized doc text is truncated safely instead of aborting sibling tools
    const overDocText = scoreLexicalDocuments('getBuildStatus', normalDocs, {
      maxDocTextLength: 100,
    });
    expect(overDocText.skipped).toBe(false);
    expect(overDocText.hits.map((h) => h.id)).toEqual(['srv:first']);

    // Single oversized doc token count is truncated safely instead of aborting sibling tools
    const overTokens = scoreLexicalDocuments('getBuildStatus', normalDocs, {
      maxTokensPerDoc: 20,
    });
    expect(overTokens.skipped).toBe(false);
    expect(overTokens.hits.map((h) => h.id)).toEqual(['srv:first']);

    // Oversized total work units still aborts the whole pass without partial results
    const overWork = scoreLexicalDocuments('getBuildStatus', normalDocs, {
      maxTotalWorkUnits: 30,
    });
    expect(overWork.skipped).toBe(true);
    expect(overWork.skipReason).toBe('budget_exceeded');
    expect(overWork.hits).toEqual([]);
  });

  it('rejects generic verbs, lone bigrams, and shared server tags for distinctivePhraseMatch while admitting distinctive business phrases and identifiers', () => {
    const docs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'store:inventory_count',
        visibleToolName: 'start_count',
        toolTags: ['盘点'],
        description: '发起仓库库存盘点与 SKU 对账规则核验',
        exposedServerName: 'store-ops',
        serverTags: ['retail-shared', 'upload-service'],
      }),
      makeDoc({
        id: 'store:traffic_profile',
        visibleToolName: 'traffic_report',
        description: '分析门店客流画像以及单店卡核销明细',
        exposedServerName: 'store-ops',
        serverTags: ['retail-shared', 'upload-service'],
      }),
      makeDoc({
        id: 'ci:build_status',
        visibleToolName: 'getBuildStatus',
        toolTags: ['SKU-42'],
        description: 'Upload or get CI pipeline status and 查询日志',
        exposedServerName: 'ci-server',
        serverTags: ['retail-shared'],
      }),
      makeDoc({
        id: 'files:uploader',
        visibleToolName: 'file_helper',
        description: '支持上传文件与门店地址查看',
        exposedServerName: 'file-server',
        serverTags: ['retail-shared'],
      }),
    ];

    // Generic English and Chinese verbs must match relevant tools without triggering distinctivePhraseMatch
    const uploadRes = scoreLexicalDocuments('upload', docs);
    expect(uploadRes.hits.map((h) => h.id)).toEqual([
      'ci:build_status',
      'store:inventory_count',
      'store:traffic_profile',
    ]);
    expect(uploadRes.hits.every((h) => h.distinctivePhraseMatch === false)).toBe(true);

    const getRes = scoreLexicalDocuments('get', docs);
    expect(getRes.hits.map((h) => h.id)).toEqual(['ci:build_status']);
    expect(getRes.hits[0].distinctivePhraseMatch).toBe(false);

    const queryZhRes = scoreLexicalDocuments('查询', docs);
    expect(queryZhRes.hits.map((h) => h.id)).toEqual(['ci:build_status']);
    expect(queryZhRes.hits[0].distinctivePhraseMatch).toBe(false);

    const uploadZhRes = scoreLexicalDocuments('上传', docs);
    expect(uploadZhRes.hits.map((h) => h.id)).toEqual(['files:uploader']);
    expect(uploadZhRes.hits[0].distinctivePhraseMatch).toBe(false);

    // Shared server tags / exposedServerName alone must NOT trigger distinctivePhraseMatch
    const sharedTagRes = scoreLexicalDocuments('retail-shared', docs);
    expect(sharedTagRes.hits.map((h) => h.id)).toEqual([
      'ci:build_status',
      'files:uploader',
      'store:inventory_count',
      'store:traffic_profile',
    ]);
    expect(sharedTagRes.hits.every((h) => h.distinctivePhraseMatch === false)).toBe(true);

    const serverNameRes = scoreLexicalDocuments('store-ops', docs);
    expect(serverNameRes.hits.map((h) => h.id)).toEqual([
      'store:inventory_count',
      'store:traffic_profile',
    ]);
    expect(serverNameRes.hits.every((h) => h.distinctivePhraseMatch === false)).toBe(true);

    // Lone 2-char CJK bigram without full >=3 phrase must NOT trigger distinctivePhraseMatch
    const loneBigramRes = scoreLexicalDocuments('门店天气', docs);
    expect(loneBigramRes.hits.map((h) => h.id)).toEqual([
      'files:uploader',
      'store:traffic_profile',
    ]);
    expect(loneBigramRes.hits.every((h) => h.distinctivePhraseMatch === false)).toBe(true);

    // Distinctive CJK phrases and identifiers MUST trigger distinctivePhraseMatch
    const countRes = scoreLexicalDocuments('库存盘点', docs);
    expect(countRes.hits[0].id).toBe('store:inventory_count');
    expect(countRes.hits[0].distinctivePhraseMatch).toBe(true);

    const trafficRes = scoreLexicalDocuments('客流画像', docs);
    expect(trafficRes.hits[0].id).toBe('store:traffic_profile');
    expect(trafficRes.hits[0].distinctivePhraseMatch).toBe(true);

    const cardRes = scoreLexicalDocuments('单店卡', docs);
    expect(cardRes.hits[0].id).toBe('store:traffic_profile');
    expect(cardRes.hits[0].distinctivePhraseMatch).toBe(true);

    const skuRuleRes = scoreLexicalDocuments('SKU 对账规则', docs);
    expect(skuRuleRes.hits[0].id).toBe('store:inventory_count');
    expect(skuRuleRes.hits[0].distinctivePhraseMatch).toBe(true);

    const buildRes = scoreLexicalDocuments('帮我看下 getBuildStatus', docs);
    expect(buildRes.hits[0].id).toBe('ci:build_status');
    expect(buildRes.hits[0].exactVisibleNameMatch).toBe(true);
    expect(buildRes.hits[0].distinctivePhraseMatch).toBe(true);

    const sku42Res = scoreLexicalDocuments('SKU-42', docs);
    expect(sku42Res.hits[0].id).toBe('ci:build_status');
    expect(sku42Res.hits[0].distinctivePhraseMatch).toBe(true);
  });

  it('blocks duplicate bare names, generic nouns, 2-char CJK tags, verb+2-char CJK queries, and disables phrase admission when enablePhrases=false', () => {
    const catalog: HybridLexicalDocument[] = [
      makeDoc({
        id: 'inventory:search_documents',
        visibleToolName: 'search_documents',
        description: 'Search warehouse docs',
        exposedServerName: 'inventory',
      }),
      makeDoc({
        id: 'billing:search_documents',
        visibleToolName: 'search_documents',
        description: 'Search billing docs',
        exposedServerName: 'billing',
      }),
      makeDoc({
        id: 'library:list_documents',
        visibleToolName: 'list_documents',
        description: 'List knowledge documents',
        exposedServerName: 'library',
      }),
      makeDoc({
        id: 'store:branch_lookup',
        visibleToolName: 'branch_lookup',
        toolTags: ['门店'],
        description: '查询库存与门店信息',
        exposedServerName: 'store',
      }),
      makeDoc({
        id: 'wms:inventory_count',
        visibleToolName: 'inventory_count',
        toolTags: ['单店卡'],
        description: '发起仓库库存盘点任务',
        exposedServerName: 'wms',
      }),
    ];

    // Duplicate search_documents and generic noun "documents" must NOT qualify as distinctivePhraseMatch
    const dupSearchRes = scoreLexicalDocuments('search_documents', catalog);
    expect(dupSearchRes.hits.map((h) => h.id)).toEqual([
      'billing:search_documents',
      'inventory:search_documents',
      'library:list_documents',
    ]);
    expect(
      dupSearchRes.hits.map((h) => ({
        id: h.id,
        exact: h.exactVisibleNameMatch,
        distinctive: h.distinctivePhraseMatch,
      })),
    ).toEqual([
      { id: 'billing:search_documents', exact: false, distinctive: false },
      { id: 'inventory:search_documents', exact: false, distinctive: false },
      { id: 'library:list_documents', exact: false, distinctive: false },
    ]);

    // 2-char CJK tag "门店" alone must NOT qualify for "门店天气"
    const shortTagRes = scoreLexicalDocuments('门店天气', catalog);
    expect(shortTagRes.hits.map((h) => h.id)).toEqual([
      'store:branch_lookup',
      'wms:inventory_count',
    ]);
    expect(shortTagRes.hits.every((h) => h.distinctivePhraseMatch === false)).toBe(true);

    // "查询库存" strips generic verb "查询" -> 2-char "库存" must NOT qualify alone
    const verbPlusTwoCharRes = scoreLexicalDocuments('查询库存', catalog);
    expect(verbPlusTwoCharRes.hits.map((h) => h.id)).toEqual([
      'store:branch_lookup',
      'wms:inventory_count',
    ]);
    expect(verbPlusTwoCharRes.hits.every((h) => h.distinctivePhraseMatch === false)).toBe(true);

    // enablePhrases=false disables both CJK contiguous phrase and compound toolTag phrase admission
    const cjkNoPhrases = scoreLexicalDocuments('库存盘点', catalog, { enablePhrases: false });
    expect(cjkNoPhrases.hits.map((h) => h.id)).toEqual(['wms:inventory_count', 'store:branch_lookup']);
    expect(cjkNoPhrases.hits.every((h) => h.distinctivePhraseMatch === false)).toBe(true);

    const tagNoPhrases = scoreLexicalDocuments('单店卡', catalog, { enablePhrases: false });
    expect(tagNoPhrases.hits.map((h) => h.id)).toEqual([
      'wms:inventory_count',
      'store:branch_lookup',
    ]);
    expect(tagNoPhrases.hits.every((h) => h.distinctivePhraseMatch === false)).toBe(true);
  });

  it('handles 1000 tools with distinct Chinese tags (with warm cache hits) and pathological repeated CJK input deterministically', () => {
    clearLexicalTokenCache();
    const catalog1000CjkTags: HybridLexicalDocument[] = Array.from({ length: 1000 }, (_, i) =>
      makeDoc({
        id: `srv${i % 20}:op_${i}`,
        visibleToolName: `operation_${i}`,
        toolTags: [`业务专有标签${i}`, `领域短语${i}`],
        description: `执行第${i}号标准业务流程并返回结构化结果`,
        exposedServerName: `svc-${i % 20}`,
        parameterNames: ['tenantId'],
      }),
    );
    catalog1000CjkTags[777].visibleToolName = 'getBuildStatus';

    const res1000Cjk = scoreLexicalDocuments('getBuildStatus', catalog1000CjkTags);
    expect(res1000Cjk.skipped).toBe(false);
    expect(res1000Cjk.hits[0].id).toBe('srv17:op_777');
    expect(Number.isFinite(res1000Cjk.elapsedMs)).toBe(true);
    expect(res1000Cjk.elapsedMs).toBeGreaterThanOrEqual(0);

    const res1000CjkWarm = scoreLexicalDocuments('getBuildStatus', catalog1000CjkTags);
    expect(res1000CjkWarm.skipped).toBe(false);
    expect(res1000CjkWarm.hits).toEqual(res1000Cjk.hits);
    expect(getLexicalTokenCacheStats().hits).toBeGreaterThanOrEqual(1000);

    const repeatedCha = '查'.repeat(400);
    const resRepeated = scoreLexicalDocuments(repeatedCha, [
      makeDoc({ id: 'srv:cha', visibleToolName: 'cha_doc', description: repeatedCha }),
    ]);
    expect(resRepeated.skipped).toBe(false);
    expect(resRepeated.hits.map((h) => h.id)).toEqual(['srv:cha']);
    expect(resRepeated.hits[0].distinctivePhraseMatch).toBe(false);
    expect(Number.isFinite(resRepeated.elapsedMs)).toBe(true);
    expect(resRepeated.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('handles empty query, empty corpus, no valid terms, deduplicates docs by id, and avoids NaN/Infinity', () => {
    const doc = makeDoc({ id: 'srv:a', visibleToolName: 'alpha', description: 'alpha tool' });

    expect(scoreLexicalDocuments('   ', [doc])).toMatchObject({
      hits: [],
      skipped: true,
      skipReason: 'empty_query',
    });

    expect(scoreLexicalDocuments('alpha', [])).toMatchObject({
      hits: [],
      skipped: true,
      skipReason: 'empty_corpus',
    });

    expect(scoreLexicalDocuments('!!! 🚀 ---', [doc])).toMatchObject({
      hits: [],
      skipped: true,
      skipReason: 'no_valid_terms',
    });

    // Duplicate doc ids: keep first occurrence only
    const dupRes = scoreLexicalDocuments('alpha', [
      makeDoc({ id: 'srv:dup', visibleToolName: 'alpha', description: 'first' }),
      makeDoc({ id: 'srv:dup', visibleToolName: 'beta', description: 'second' }),
    ]);
    expect(dupRes.hits).toHaveLength(1);
    expect(dupRes.hits[0].id).toBe('srv:dup');
    expect(Number.isFinite(dupRes.hits[0].lexicalScore)).toBe(true);
    expect(dupRes.hits[0].lexicalScore).toBeGreaterThan(0);

    // Boilerplate word shared across all >=3 documents must not qualify as distinctivePhraseMatch
    const boilerplateDocs: HybridLexicalDocument[] = [
      makeDoc({ id: 's:1', visibleToolName: 'one', description: 'enterprise assistant helper' }),
      makeDoc({ id: 's:2', visibleToolName: 'two', description: 'enterprise assistant helper' }),
      makeDoc({ id: 's:3', visibleToolName: 'three', description: 'enterprise assistant helper' }),
    ];
    const boilerplateRes = scoreLexicalDocuments('enterprise', boilerplateDocs);
    expect(boilerplateRes.hits).toHaveLength(3);
    expect(boilerplateRes.hits.every((h) => h.distinctivePhraseMatch === false)).toBe(true);

    // Zero matches returns empty hits with skipped=false
    const zeroMatch = scoreLexicalDocuments('nonexistent_term_xyz', [doc]);
    expect(zeroMatch).toMatchObject({
      hits: [],
      skipped: false,
    });

    // All-empty fields corpus produces no NaN/Infinity and returns empty hits
    const emptyFieldsRes = scoreLexicalDocuments('alpha', [
      makeDoc({ id: 'srv:empty1' }),
      makeDoc({ id: 'srv:empty2' }),
    ]);
    expect(emptyFieldsRes.skipped).toBe(false);
    expect(emptyFieldsRes.hits).toEqual([]);
  });

  it('scores a 400-char Chinese description and large 300/1000-tool catalogs cleanly under default budgets', () => {
    const longCjkDesc = '仓库门店商品库存盘点与调拨对账规则明细查询接口说明文档。'.repeat(15);
    expect(longCjkDesc.length).toBeGreaterThanOrEqual(400);

    const cjkRes = scoreLexicalDocuments('库存盘点', [
      makeDoc({ id: 'wms:count', visibleToolName: 'inventory_count', description: longCjkDesc }),
    ]);
    expect(cjkRes.skipped).toBe(false);
    expect(cjkRes.hits).toHaveLength(1);
    expect(cjkRes.hits[0].id).toBe('wms:count');
    expect(cjkRes.hits[0].distinctivePhraseMatch).toBe(true);

    const taggedCatalog300: HybridLexicalDocument[] = Array.from({ length: 300 }, (_, i) =>
      makeDoc({
        id: `srv${i % 10}:tool_${i}`,
        visibleToolName: `tool_${i}`,
        toolTags: [`domain-tag-${i}`, `业务标签${i}`],
        description: `Tool ${i} handles enterprise workflow step ${i} for catalog benchmarking.`,
        exposedServerName: `server-${i % 10}`,
        serverTags: [`srv-tag-${i % 10}`],
        parameterNames: ['id', 'limit'],
      }),
    );
    taggedCatalog300[150].description = '发起仓库库存盘点任务与差异核对';

    const res300 = scoreLexicalDocuments('库存盘点', taggedCatalog300);
    expect(res300.skipped).toBe(false);
    expect(res300.hits[0].id).toBe('srv0:tool_150');

    const catalog1000: HybridLexicalDocument[] = Array.from({ length: 1000 }, (_, i) =>
      makeDoc({
        id: `srv${i % 20}:op_${i}`,
        visibleToolName: `operation_${i}`,
        toolTags: [`tag_${i}`],
        description: `Standard operation ${i} for service ${i % 20} telemetry and reporting.`,
        exposedServerName: `svc-${i % 20}`,
        parameterNames: ['tenantId'],
      }),
    );
    catalog1000[777].visibleToolName = 'getBuildStatus';

    const res1000 = scoreLexicalDocuments('getBuildStatus', catalog1000);
    expect(res1000.skipped).toBe(false);
    expect(res1000.hits[0].id).toBe('srv17:op_777');
    expect(res1000.hits[0].exactVisibleNameMatch).toBe(true);
  });

  it('prevents 2-char CJK tool names from triggering substring exactVisibleNameMatch while keeping exact match', () => {
    const docs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'bi:profile_short',
        visibleToolName: '画像',
        description: '分析门店客流画像数据',
      }),
      makeDoc({
        id: 'bi:card_three',
        visibleToolName: '单店卡',
        description: '单店卡余额查询',
      }),
    ];

    const subRes = scoreLexicalDocuments('客流画像', docs);
    const shortHit = subRes.hits.find((h) => h.id === 'bi:profile_short');
    expect(shortHit).toBeDefined();
    expect(shortHit?.exactVisibleNameMatch).toBe(false);

    const exactRes = scoreLexicalDocuments('画像', docs);
    expect(exactRes.hits[0].id).toBe('bi:profile_short');
    expect(exactRes.hits[0].exactVisibleNameMatch).toBe(true);

    const threeCharSubRes = scoreLexicalDocuments('帮我查询单店卡余额', docs);
    const threeCharHit = threeCharSubRes.hits.find((h) => h.id === 'bi:card_three');
    expect(threeCharHit?.exactVisibleNameMatch).toBe(true);
  });

  it('gracefully truncates per-doc maxTokensPerDoc in flat mode, skips on >256 query tokens, and tolerates missing array fields', () => {
    const docs: HybridLexicalDocument[] = [
      makeDoc({ id: 'srv:small', visibleToolName: 'alpha', description: 'alpha beta' }),
      makeDoc({
        id: 'srv:over',
        visibleToolName: 'gamma',
        description: `${Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ')} tailonlymarker`,
      }),
    ];

    const flatTruncatedRes = scoreLexicalDocuments('alpha', docs, {
      mode: 'flat',
      maxTokensPerDoc: 10,
    });
    expect(flatTruncatedRes.skipped).toBe(false);
    expect(flatTruncatedRes.hits.map((h) => h.id)).toEqual(['srv:small']);

    // Tail tokens past maxTokensPerDoc on srv:over are dropped while prefix tokens remain searchable
    const flatTailRes = scoreLexicalDocuments('tailonlymarker', docs, {
      mode: 'flat',
      maxTokensPerDoc: 10,
    });
    expect(flatTailRes.skipped).toBe(false);
    expect(flatTailRes.hits).toEqual([]);

    const flatHeadRes = scoreLexicalDocuments('gamma', docs, {
      mode: 'flat',
      maxTokensPerDoc: 10,
    });
    expect(flatHeadRes.skipped).toBe(false);
    expect(flatHeadRes.hits.map((h) => h.id)).toEqual(['srv:over']);

    // Query with >256 unique tokens skips with budget_exceeded rather than silently truncating
    const hugeUniqueQuery = Array.from({ length: 260 }, (_, i) => `tok${i}`).join(' ');
    const queryCapRes = scoreLexicalDocuments(hugeUniqueQuery, [docs[0]]);
    expect(queryCapRes.skipped).toBe(true);
    expect(queryCapRes.skipReason).toBe('budget_exceeded');
    expect(queryCapRes.hits).toEqual([]);

    // Missing runtime array fields must not throw TypeError
    const malformedDoc = {
      id: 'srv:partial',
      visibleToolName: 'getBuildStatus',
      description: 'Check build status',
      exposedServerName: 'ci',
    } as unknown as HybridLexicalDocument;

    const partialRes = scoreLexicalDocuments('getBuildStatus', [malformedDoc]);
    expect(partialRes.skipped).toBe(false);
    expect(partialRes.hits).toHaveLength(1);
    expect(partialRes.hits[0].id).toBe('srv:partial');
  });

  it('filters English and Chinese function/stop words from BM25 scoring while preserving meaningful business terms (R020 regression)', () => {
    const r020Docs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'billing:search_documents',
        visibleToolName: 'search_documents',
        description:
          '搜索发票对账规则、开票操作说明与财务手册。Search invoice reconciliation policies and billing guides.',
        exposedServerName: 'billing',
      }),
      makeDoc({
        id: 'planning:search_documents',
        visibleToolName: 'search_documents',
        description:
          '搜索项目立项书、评审材料和会议纪要。Search project proposals, review materials, and meeting minutes.',
        exposedServerName: 'planning',
      }),
    ];

    const r020Res = scoreLexicalDocuments('哪份制度讲了票据和账目该怎么核对？', r020Docs);
    expect(r020Res.skipped).toBe(false);
    // planning shares only the Chinese conjunction "和" and must NOT receive a positive BM25 score
    expect(r020Res.hits.map((h) => h.id)).not.toContain('planning:search_documents');

    const planningOnly = scoreLexicalDocuments('哪份制度讲了票据和账目该怎么核对？', [r020Docs[1]]);
    expect(planningOnly.skipped).toBe(false);
    expect(planningOnly.hits).toEqual([]);

    // Stop-word-only queries return no_valid_terms even if a doc has a matching stop-word phrase tag
    const stopTagDocs: HybridLexicalDocument[] = [
      ...r020Docs,
      makeDoc({
        id: 'noise:stop_tags',
        visibleToolName: 'guide_helper',
        toolTags: ['how to', '的 和 了'],
        description: 'how to use this guide 的 和 了',
      }),
    ];
    expect(scoreLexicalDocuments('的 和 了', stopTagDocs)).toMatchObject({
      hits: [],
      skipped: true,
      skipReason: 'no_valid_terms',
    });
    expect(scoreLexicalDocuments('how to', stopTagDocs)).toMatchObject({
      hits: [],
      skipped: true,
      skipReason: 'no_valid_terms',
    });
    expect(scoreLexicalDocuments('the and of how to what is', stopTagDocs)).toMatchObject({
      hits: [],
      skipped: true,
      skipReason: 'no_valid_terms',
    });
    // Mixed query with substantive term must still ignore stop-word-only corpus phrase tags
    const mixedStopTagRes = scoreLexicalDocuments('how to reconciliation', stopTagDocs);
    expect(mixedStopTagRes.skipped).toBe(false);
    expect(mixedStopTagRes.hits.map((h) => h.id)).not.toContain('noise:stop_tags');

    // Stop words must not inflate len(d) in BM25
    const conciseDoc = [makeDoc({ id: 'srv:a', description: 'sku alpha' })];
    const stopPaddedDoc = [
      makeDoc({
        id: 'srv:a',
        description: 'the and of to in sku for with how what 的 了 和 与 在 是 alpha',
      }),
    ];
    const conciseScore = scoreLexicalDocuments('sku', conciseDoc, { mode: 'flat' }).hits[0]
      .lexicalScore;
    const paddedScore = scoreLexicalDocuments('sku', stopPaddedDoc, { mode: 'flat' }).hits[0]
      .lexicalScore;
    expect(paddedScore).toBeCloseTo(conciseScore, 10);

    // Meaningful short terms, acronyms, codes, identifiers, and single Han business nouns stay intact
    const domainDocs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'ops:acronyms',
        visibleToolName: 'getBuildStatus',
        toolTags: ['SKU', 'CI', 'CSV', 'PO', 'VAT', 'BOM', 'SLA', 'CVE'],
        description: 'Handles code 42, BX-028, sku_balance, 库存盘点, 客流画像, SKU 对账规则, 单店卡',
        parameterNames: ['单', '卡', '票', '库', '货', '账'],
      }),
    ];

    for (const term of [
      'SKU',
      'CI',
      'CSV',
      'PO',
      'VAT',
      'BOM',
      'SLA',
      'CVE',
      '42',
      'BX-028',
      'getBuildStatus',
      'sku_balance',
      '单',
      '卡',
      '票',
      '库',
      '货',
      '账',
      '库存盘点',
      '客流画像',
      'SKU 对账规则',
      '单店卡',
    ]) {
      const res = scoreLexicalDocuments(term, domainDocs);
      expect(res.skipped).toBe(false);
      expect(res.hits.map((h) => h.id)).toEqual(['ops:acronyms']);
    }
  });

  it('truncates single 4001-char tool descriptions by field priority and UTF-16 safety without aborting a 20-tool catalog', () => {
    const catalog20: HybridLexicalDocument[] = Array.from({ length: 20 }, (_, i) =>
      makeDoc({
        id: `srv:tool_${i}`,
        visibleToolName: `service_tool_${i}`,
        toolTags: [`tag_${i}`],
        description: `Standard tool ${i} description for catalog scoring.`,
        exposedServerName: `server_${i}`,
        parameterNames: [`param_${i}`],
      }),
    );

    catalog20[0] = makeDoc({
      id: 'srv:oversized_ascii',
      visibleToolName: 'invoice_reconcile',
      toolTags: ['billing_tag'],
      parameterNames: ['invoiceId'],
      exposedServerName: 'finance_srv',
      serverTags: ['erp_tag'],
      serverDescription: 'Finance server description',
      description: `keptprefixmarker ${'a'.repeat(4001)} droppedtailmarker`,
    });

    catalog20[1] = makeDoc({
      id: 'srv:oversized_cjk',
      visibleToolName: 'cjk_reconcile',
      toolTags: ['财务标签'],
      parameterNames: ['ledgerId'],
      exposedServerName: 'ledger_srv',
      description: `保留前缀段 ${'中'.repeat(4001)} 截断尾句`,
    });

    // Sibling tool remains scored cleanly
    const siblingRes = scoreLexicalDocuments('service_tool_15', catalog20);
    expect(siblingRes.skipped).toBe(false);
    expect(siblingRes.hits[0].id).toBe('srv:tool_15');

    // Oversized tool itself remains searchable via name, tags, parameters, server, and description prefix
    for (const q of [
      'invoice_reconcile',
      'billing_tag',
      'invoiceId',
      'finance_srv',
      'erp_tag',
      'keptprefixmarker',
    ]) {
      const res = scoreLexicalDocuments(q, catalog20);
      expect(res.skipped).toBe(false);
      expect(res.hits.map((h) => h.id)).toContain('srv:oversized_ascii');
    }

    // Dropped tail past 4000-char doc budget is excluded
    const droppedAsciiRes = scoreLexicalDocuments('droppedtailmarker', catalog20);
    expect(droppedAsciiRes.skipped).toBe(false);
    expect(droppedAsciiRes.hits).toEqual([]);

    const keptCjkRes = scoreLexicalDocuments('保留前缀段', catalog20);
    expect(keptCjkRes.skipped).toBe(false);
    expect(keptCjkRes.hits[0].id).toBe('srv:oversized_cjk');

    const droppedCjkRes = scoreLexicalDocuments('截断尾句', catalog20);
    expect(droppedCjkRes.skipped).toBe(false);
    expect(droppedCjkRes.hits).toEqual([]);

    // Field priority under tight maxDocTextLength: name/tags -> parameters -> server/tags -> description
    const priorityDoc = makeDoc({
      id: 'srv:priority',
      visibleToolName: 'priorityname',
      parameterNames: ['priorityparam'],
      exposedServerName: 'priorityserver',
      description: 'prioritydescription',
    });
    // Budget 45 chars: "priorityname"(12) + "priorityparam"(13) + "priorityserver"(14) = 39 chars, leaving 6 chars for description
    expect(
      scoreLexicalDocuments('priorityname', [priorityDoc], { maxDocTextLength: 45 }).hits.map(
        (h) => h.id,
      ),
    ).toEqual(['srv:priority']);
    expect(
      scoreLexicalDocuments('priorityparam', [priorityDoc], { maxDocTextLength: 45 }).hits.map(
        (h) => h.id,
      ),
    ).toEqual(['srv:priority']);
    expect(
      scoreLexicalDocuments('priorityserver', [priorityDoc], { maxDocTextLength: 45 }).hits.map(
        (h) => h.id,
      ),
    ).toEqual(['srv:priority']);
    expect(
      scoreLexicalDocuments('prioritydescription', [priorityDoc], { maxDocTextLength: 45 }).hits,
    ).toEqual([]);

    // Tool tags totaling >512 chars are preserved in full when total doc text is under maxDocTextLength
    const manyTags = Array.from({ length: 45 }, (_, i) => `domain_tag_${String(i).padStart(2, '0')}`);
    manyTags.push('tail_high_priority_tag');
    expect(manyTags.join(' ').length).toBeGreaterThan(600);
    const tagHeavyDoc = makeDoc({
      id: 'srv:many_tags',
      visibleToolName: 'tag_heavy_tool',
      toolTags: manyTags,
      description: 'Short description well within the 4000-char total document budget.',
    });
    const tailTagRes = scoreLexicalDocuments('tail_high_priority_tag', [tagHeavyDoc]);
    expect(tailTagRes.skipped).toBe(false);
    expect(tailTagRes.hits.map((h) => h.id)).toEqual(['srv:many_tags']);

    // UTF-16 surrogate pair right at the truncation boundary must not split surrogates or throw
    const boundaryDoc = makeDoc({
      id: 'srv:surrogate',
      visibleToolName: 'rocket_tool',
      description: `keepme ${'a'.repeat(31)}🚀tailaftermarker`,
    });
    // 11 chars for visibleToolName + 39 chars remaining for description -> index 38 is high surrogate of 🚀
    const surrogateRes = scoreLexicalDocuments('keepme', [boundaryDoc], {
      maxDocTextLength: 50,
    });
    expect(surrogateRes.skipped).toBe(false);
    expect(surrogateRes.hits[0].id).toBe('srv:surrogate');
    const surrogateTail = scoreLexicalDocuments('tailaftermarker', [boundaryDoc], {
      maxDocTextLength: 50,
    });
    expect(surrogateTail.skipped).toBe(false);
    expect(surrogateTail.hits).toEqual([]);

    // CJK Extension B surrogate pair (U+20000) right at truncation boundary stays safe
    const extBBoundaryDoc = makeDoc({
      id: 'srv:extb',
      visibleToolName: 'extb_tool',
      description: `前缀标${'x'.repeat(37)}𠀀后段词`,
    });
    // 9 chars for visibleToolName + 41 chars remaining -> index 40 is high surrogate of 𠀀
    const extBRes = scoreLexicalDocuments('前缀标', [extBBoundaryDoc], {
      maxDocTextLength: 50,
    });
    expect(extBRes.skipped).toBe(false);
    expect(extBRes.hits[0].id).toBe('srv:extb');
    const extBTail = scoreLexicalDocuments('后段词', [extBBoundaryDoc], {
      maxDocTextLength: 50,
    });
    expect(extBTail.skipped).toBe(false);
    expect(extBTail.hits).toEqual([]);
  });

  it('uses a bounded content-addressed pre-tokenization LRU cache with auto-invalidation and cross-user DF isolation', () => {
    clearLexicalTokenCache();
    expect(getLexicalTokenCacheStats()).toEqual({
      size: 0,
      maxEntries: 2048,
      estimatedBytes: 0,
      maxBytes: 8 * 1024 * 1024,
      hits: 0,
      misses: 0,
    });

    const baseDocs: HybridLexicalDocument[] = Array.from({ length: 10 }, (_, i) =>
      makeDoc({
        id: `srv:t_${i}`,
        visibleToolName: `tool_${i}`,
        description: `reconciliation workflow item_${i}`,
        parameterNames: ['secretParam', `arg_${i}`],
        exposedServerName: 'finance',
      }),
    );

    // Cold pass: 10 misses
    const coldRes = scoreLexicalDocuments('reconciliation', baseDocs);
    expect(coldRes.skipped).toBe(false);
    expect(getLexicalTokenCacheStats()).toMatchObject({ size: 10, hits: 0, misses: 10 });

    // Warm pass: 10 hits
    const warmRes = scoreLexicalDocuments('reconciliation', baseDocs);
    expect(warmRes.skipped).toBe(false);
    expect(warmRes.hits).toEqual(coldRes.hits);
    expect(getLexicalTokenCacheStats()).toMatchObject({ size: 10, hits: 10, misses: 10 });

    // Description override, hidden parameter, and alias change auto-invalidate via content key
    const mutatedDoc = makeDoc({
      id: 'srv:t_0',
      visibleToolName: 'aliased_tool_0',
      description: 'completely_new_override_desc',
      parameterNames: ['arg_0'],
      exposedServerName: 'finance',
    });
    expect(scoreLexicalDocuments('completely_new_override_desc', [mutatedDoc]).hits[0].id).toBe(
      'srv:t_0',
    );
    expect(scoreLexicalDocuments('secretParam', [mutatedDoc]).hits).toEqual([]);
    const aliasRes = scoreLexicalDocuments('aliased_tool_0', [mutatedDoc]);
    expect(aliasRes.hits[0].exactVisibleNameMatch).toBe(true);

    // Active phrase queries must not mutate or corrupt cached base token maps
    const phraseDoc = makeDoc({
      id: 'srv:cpp',
      visibleToolName: 'cpp_builder',
      toolTags: ['c++'],
      description: 'Compile c++ modules and alpha targets',
    });
    clearLexicalTokenCache();
    const baseCold = scoreLexicalDocuments('alpha', [phraseDoc]);
    const withPhrase = scoreLexicalDocuments('c++', [phraseDoc]);
    expect(withPhrase.hits[0].id).toBe('srv:cpp');
    expect(withPhrase.hits[0].matchedTerms).toContain('c++');
    const baseAfterPhrase = scoreLexicalDocuments('alpha', [phraseDoc]);
    expect(baseAfterPhrase.hits[0].lexicalScore).toBeCloseTo(baseCold.hits[0].lexicalScore, 12);

    // Cross-user DF isolation: User A's private corpus warming the cache MUST NOT shift User B's BM25 score
    const userBDocs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'shared:invoice',
        visibleToolName: 'invoice_check',
        description: 'reconciliation billing ledger',
        exposedServerName: 'billing',
      }),
      makeDoc({
        id: 'shared:shipping',
        visibleToolName: 'shipping_check',
        description: 'warehouse parcel dispatch',
        exposedServerName: 'wms',
      }),
    ];
    const userAPrivateDocs: HybridLexicalDocument[] = [
      ...userBDocs,
      ...Array.from({ length: 15 }, (_, i) =>
        makeDoc({
          id: `privateA:doc_${i}`,
          visibleToolName: `private_reconcile_${i}`,
          description: 'reconciliation private audit ledger',
          exposedServerName: 'private-a',
        }),
      ),
    ];

    clearLexicalTokenCache();
    const userBCold = scoreLexicalDocuments('reconciliation', userBDocs);
    clearLexicalTokenCache();
    // Warm cache with User A's high-DF private catalog first
    scoreLexicalDocuments('reconciliation', userAPrivateDocs);
    const userBWarm = scoreLexicalDocuments('reconciliation', userBDocs);

    expect(userBWarm.hits).toHaveLength(userBCold.hits.length);
    expect(userBWarm.hits[0].id).toBe(userBCold.hits[0].id);
    expect(userBWarm.hits[0].lexicalScore).toBeCloseTo(userBCold.hits[0].lexicalScore, 12);

    // Bounded LRU capacity: inserting >2048 distinct docs caps cache size at 2048
    clearLexicalTokenCache();
    const batch1: HybridLexicalDocument[] = Array.from({ length: 1100 }, (_, i) =>
      makeDoc({
        id: `b1:${i}`,
        visibleToolName: `b1_tool_${i}`,
        description: `unique batch one content ${i}`,
      }),
    );
    const batch2: HybridLexicalDocument[] = Array.from({ length: 1100 }, (_, i) =>
      makeDoc({
        id: `b2:${i}`,
        visibleToolName: `b2_tool_${i}`,
        description: `unique batch two content ${i}`,
      }),
    );
    scoreLexicalDocuments('unique', batch1);
    scoreLexicalDocuments('unique', batch2);
    const boundedStats = getLexicalTokenCacheStats();
    expect(boundedStats.size).toBe(2048);
    expect(boundedStats.maxEntries).toBe(2048);

    // LRU eviction order: touching oldest entry keeps it alive while unaccessed entries evict
    clearLexicalTokenCache();
    scoreLexicalDocuments('unique', batch1);
    // Access b1:0 again so it becomes MRU; b1:1..b1:152 become oldest
    scoreLexicalDocuments('b1_tool_0', [batch1[0]]);
    scoreLexicalDocuments('unique', batch2);
    const beforeProbe = getLexicalTokenCacheStats();
    scoreLexicalDocuments('b1_tool_0', [batch1[0]]);
    const afterProbeMru = getLexicalTokenCacheStats();
    expect(afterProbeMru.hits).toBe(beforeProbe.hits + 1);
    expect(afterProbeMru.misses).toBe(beforeProbe.misses);
    scoreLexicalDocuments('b1_tool_1', [batch1[1]]);
    const afterProbeEvicted = getLexicalTokenCacheStats();
    expect(afterProbeEvicted.misses).toBe(afterProbeMru.misses + 1);

    // Oversized 1 MiB descriptions are detached on truncation and cache remains bounded
    clearLexicalTokenCache();
    const hugeMarkers = ['alphaone', 'betatwo', 'gammathree'];
    const hugeDocs: HybridLexicalDocument[] = hugeMarkers.map((marker, i) =>
      makeDoc({
        id: `huge:${i}`,
        visibleToolName: `toolname_${i}`,
        description: `${marker} ${'x'.repeat(1_048_576)}`,
      }),
    );
    const hugeCold = scoreLexicalDocuments('betatwo', hugeDocs);
    expect(hugeCold.skipped).toBe(false);
    expect(hugeCold.hits.map((h) => h.id)).toEqual(['huge:1']);
    expect(getLexicalTokenCacheStats()).toMatchObject({ size: 3, hits: 0, misses: 3 });

    const hugeWarm = scoreLexicalDocuments('betatwo', hugeDocs);
    expect(hugeWarm.hits).toEqual(hugeCold.hits);
    expect(getLexicalTokenCacheStats()).toMatchObject({ size: 3, hits: 3, misses: 3 });
  });

  it('rejects stop-word and generic multi-word toolTags in H3 admission while preserving legitimate technical tags (Bug 1b)', () => {
    const stopTagDoc = makeDoc({
      id: 'noise:stop_tags',
      visibleToolName: 'generic_helper',
      toolTags: [
        'how to',
        'this is for',
        'can you please',
        'the and',
        '什么 如何',
        '这些 哪些',
        '的 和 了',
        '什么怎么如何',
        'get list',
        'get/list',
        'get.list',
        'get: list',
      ],
      description: 'shared boilerplate word across tools',
    });
    const peerDoc = makeDoc({
      id: 'peer:other',
      visibleToolName: 'other_helper',
      description: 'shared boilerplate word across tools',
    });

    for (const q of [
      'how to shared',
      'this is for shared',
      'can you please shared',
      'the and shared',
      '什么 如何 shared',
      '这些 哪些 shared',
      '的 和 了 shared',
      '什么怎么如何 shared',
      'get list shared',
      'get/list',
      'get.list',
      'get: list',
    ]) {
      const res = scoreLexicalDocuments(q, [stopTagDoc, peerDoc]);
      const hit = res.hits.find((h) => h.id === 'noise:stop_tags');
      expect(hit).toBeDefined();
      expect(hit?.distinctivePhraseMatch).toBe(false);

      // Must also be blocked from union lexical-only H3 admission
      const fused = fuseHybridCandidates({
        vectorIds: ['peer:other'],
        lexicalHits: res.hits,
        mode: 'union',
        allowLexicalOnly: true,
      });
      expect(fused.map((c) => c.id)).toEqual(['peer:other']);
    }

    const techTagDocs: HybridLexicalDocument[] = [
      makeDoc({ id: 't:k8s', visibleToolName: 'cluster_ops', toolTags: ['k8s'], description: 'manage workloads' }),
      makeDoc({ id: 't:cicd', visibleToolName: 'pipeline_ops', toolTags: ['ci/cd'], description: 'run builds' }),
      makeDoc({ id: 't:cpp', visibleToolName: 'native_build', toolTags: ['c++'], description: 'compile binaries' }),
      makeDoc({ id: 't:dotnet', visibleToolName: 'clr_build', toolTags: ['.net'], description: 'build assemblies' }),
      makeDoc({ id: 't:vat', visibleToolName: 'tax_calc', toolTags: ['vat'], description: 'compute taxes' }),
      makeDoc({ id: 't:ocr', visibleToolName: 'scan_img', toolTags: ['ocr'], description: 'extract characters' }),
      makeDoc({ id: 't:sku42', visibleToolName: 'item_lookup', toolTags: ['sku-42'], description: 'lookup stock' }),
      makeDoc({ id: 't:card', visibleToolName: 'card_ops', toolTags: ['单店卡'], description: '门店卡核销' }),
    ];

    for (const [query, expectedId] of [
      ['k8s', 't:k8s'],
      ['ci/cd', 't:cicd'],
      ['c++', 't:cpp'],
      ['.net', 't:dotnet'],
      ['vat', 't:vat'],
      ['ocr', 't:ocr'],
      ['sku-42', 't:sku42'],
      ['单店卡', 't:card'],
    ] as const) {
      const res = scoreLexicalDocuments(query, techTagDocs);
      const hit = res.hits.find((h) => h.id === expectedId);
      expect(hit).toBeDefined();
      expect(hit?.distinctivePhraseMatch).toBe(true);
    }
  });

  it('filters multi-char Chinese stop terms and avoids cross-stop bigrams when Intl.Segmenter is unavailable (Bug 1c)', () => {
    try {
      _setWordSegmenterForTest(null);

      // 1. R020 query without Intl.Segmenter: multi-char and single-char stop words filtered,
      // and no spurious cross-stop bigrams like 么核 / 和账 / 该怎.
      const r020Docs: HybridLexicalDocument[] = [
        makeDoc({
          id: 'billing:search_documents',
          visibleToolName: 'search_documents',
          description: '搜索发票对账规则、制度票据核对与财务手册。',
          exposedServerName: 'billing',
        }),
        makeDoc({
          id: 'planning:stop_only_overlap',
          visibleToolName: 'search_documents',
          description: '搜索立项书、评审材料和会议纪要，哪份该怎么讲了。',
          exposedServerName: 'planning',
        }),
        makeDoc({
          id: 'noise:spurious_bigrams',
          visibleToolName: 'noise_tool',
          description: '么核 和账 该怎 了票 讲了 哪份 怎么',
          exposedServerName: 'noise',
        }),
      ];
      const r020Res = scoreLexicalDocuments('哪份制度讲了票据和账目该怎么核对？', r020Docs);
      expect(r020Res.skipped).toBe(false);
      // planning shares only stop words (和 / 哪份 / 该 / 怎么 / 讲 / 了) and must NOT match at all
      expect(r020Res.hits.map((h) => h.id)).not.toContain('planning:stop_only_overlap');
      expect(r020Res.hits[0]?.id).toBe('billing:search_documents');
      // Neither billing nor noise may match any filtered stop word or cross-stop bigram
      for (const hit of r020Res.hits) {
        for (const forbidden of ['哪份', '怎么', '和', '了', '该', '讲', '么核', '和账', '该怎', '了票', '讲了']) {
          expect(hit.matchedTerms).not.toContain(forbidden);
        }
      }

      // 2. Pure multi-char Chinese stop-word query returns no_valid_terms
      const stopOnlyRes = scoreLexicalDocuments('怎么可以应该一下', r020Docs);
      expect(stopOnlyRes).toMatchObject({
        hits: [],
        skipped: true,
        skipReason: 'no_valid_terms',
      });

      // 3. Business compounds stay intact without Intl.Segmenter
      const bizDocs: HybridLexicalDocument[] = [
        makeDoc({ id: 'b:reconcile', description: '月度对账报表' }),
        makeDoc({ id: 'b:online', description: '在线客服状态' }),
        makeDoc({ id: 'b:arrival', description: '仓库到货通知' }),
        makeDoc({ id: 'b:vat', description: '增值税专用发票' }),
        makeDoc({ id: 'b:inventory', description: '门店库存盘点任务' }),
      ];
      for (const [term, expectedId] of [
        ['对账', 'b:reconcile'],
        ['在线', 'b:online'],
        ['到货', 'b:arrival'],
        ['增值税', 'b:vat'],
        ['库存盘点', 'b:inventory'],
      ] as const) {
        const res = scoreLexicalDocuments(term, bizDocs);
        expect(res.skipped).toBe(false);
        expect(res.hits[0]?.id).toBe(expectedId);
      }
    } finally {
      _setWordSegmenterForTest(undefined);
    }
  });

  it('bounds massive toolTags per document before phrase scanning so one pathological tool never triggers corpus-wide budget_exceeded (Bug 1d)', () => {
    const normalDocs: HybridLexicalDocument[] = Array.from({ length: 10 }, (_, i) =>
      makeDoc({
        id: `normal:tool_${i}`,
        visibleToolName: `normal_tool_${i}`,
        toolTags: [`domain_${i}`],
        description: `Normal tool ${i} description for standard workflow`,
        exposedServerName: 'normal-srv',
      }),
    );
    normalDocs[3].visibleToolName = 'invoice_reconcile_pro';
    normalDocs[3].description = 'Reconcile monthly billing ledger and invoice_reconcile_pro workflow';

    const hugeUniqueTags = Array.from(
      { length: 50_000 },
      (_, i) => `超长唯一标签_${i}_${'x'.repeat(24)}`,
    );
    hugeUniqueTags.push('taildroppeduniquemarker99999');

    const pathologicalDoc = makeDoc({
      id: 'evil:tag_flood',
      visibleToolName: 'tag_flood_tool',
      toolTags: hugeUniqueTags,
      description: 'Pathological tool with 50k unique tags',
      exposedServerName: 'evil-srv',
    });

    const corpus = [pathologicalDoc, ...normalDocs];

    // Under a tight maxTotalWorkUnits (< 50_000), scanning unbounded raw tags would trip budget_exceeded
    const resTightBudget = scoreLexicalDocuments('invoice_reconcile_pro', corpus, {
      maxTotalWorkUnits: 30_000,
    });
    expect(resTightBudget.skipped).toBe(false);
    expect(resTightBudget.skipReason).toBeUndefined();
    expect(resTightBudget.hits[0]?.id).toBe('normal:tool_3');

    // Dropped tail tag past maxDocTextLength must not match or trigger distinctivePhraseMatch
    const tailRes = scoreLexicalDocuments('taildroppeduniquemarker99999', corpus, {
      maxTotalWorkUnits: 30_000,
    });
    expect(tailRes.skipped).toBe(false);
    expect(tailRes.hits).toEqual([]);

    // Pathological doc's own visible name & early in-budget tag still remain searchable
    const prefixRes = scoreLexicalDocuments('tag_flood_tool', corpus, {
      maxTotalWorkUnits: 30_000,
    });
    expect(prefixRes.skipped).toBe(false);
    expect(prefixRes.hits[0]?.id).toBe('evil:tag_flood');

    // Out-of-budget serverTags after non-ASCII parameters must NOT leak into preservePhrases
    // or flip distinctivePhraseMatch on a sibling tool that only mentions "ci/cd" in description.
    const descOnlyPeer = makeDoc({
      id: 'peer:desc_only',
      visibleToolName: 'plain_runner',
      description: 'Runs ci/cd scripts for deployment',
    });
    const nonAsciiBudgetExhausted = makeDoc({
      id: 'budget:non_ascii_params',
      visibleToolName: 'alpha',
      parameterNames: ['中'.repeat(3993)],
      exposedServerName: 'srv',
      serverTags: ['ci/cd'],
    });
    const leakCheck = scoreLexicalDocuments('ci/cd', [nonAsciiBudgetExhausted, descOnlyPeer]);
    expect(leakCheck.skipped).toBe(false);
    const peerHit = leakCheck.hits.find((h) => h.id === 'peer:desc_only');
    expect(peerHit).toBeDefined();
    expect(peerHit?.distinctivePhraseMatch).toBe(false);

    // 130 out-of-budget bigram serverTags matching a 131-term query must NOT push queryTerms > 256
    const queryWords131 = Array.from(
      { length: 131 },
      (_, i) => `qw${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`,
    );
    const outOfBudgetBigramTags = Array.from(
      { length: 130 },
      (_, i) => `${queryWords131[i]} ${queryWords131[i + 1]}`,
    );
    const serverTagOverflowDoc = makeDoc({
      id: 'budget:server_tag_overflow',
      visibleToolName: 'alpha',
      parameterNames: ['中'.repeat(3993)],
      exposedServerName: 'srv',
      serverTags: outOfBudgetBigramTags,
    });
    const targetFor131 = makeDoc({
      id: 'target:match_qw',
      visibleToolName: 'target_qw',
      description: `${queryWords131[0]} ${queryWords131[1]} ${queryWords131[2]}`,
    });
    const overflowRes = scoreLexicalDocuments(queryWords131.join(' '), [
      serverTagOverflowDoc,
      targetFor131,
    ]);
    expect(overflowRes.skipped).toBe(false);
    expect(overflowRes.skipReason).toBeUndefined();
    expect(overflowRes.hits[0]?.id).toBe('target:match_qw');

    // NFKC-expanding characters (U+FDFA expands 1 -> 18 chars) exhausting toolName budget must
    // also exclude out-of-budget toolTags from preservePhrases and H3 admission.
    const nfkcExpandingDoc = makeDoc({
      id: 'budget:nfkc_expand',
      visibleToolName: '\uFDFA'.repeat(222), // 222 * 18 = 3996 chars after NFKC, leaving only 4 chars
      toolTags: ['ci/cd'],
      description: 'short desc',
    });
    const nfkcLeakCheck = scoreLexicalDocuments('ci/cd', [nfkcExpandingDoc, descOnlyPeer]);
    expect(nfkcLeakCheck.skipped).toBe(false);
    const nfkcPeerHit = nfkcLeakCheck.hits.find((h) => h.id === 'peer:desc_only');
    expect(nfkcPeerHit).toBeDefined();
    expect(nfkcPeerHit?.distinctivePhraseMatch).toBe(false);
    const nfkcDocHit = nfkcLeakCheck.hits.find((h) => h.id === 'budget:nfkc_expand');
    expect(nfkcDocHit?.distinctivePhraseMatch ?? false).toBe(false);

    // Cache key boundary isolation: intact vs truncated tags (both warm orders) and spaced single tag vs split tags
    const serverIntactDoc = makeDoc({
      id: 'cachekey:srv_boundary',
      visibleToolName: 'alpha',
      parameterNames: ['x'.repeat(3986)], // 5 + 3986 = 3991 -> 9 chars left: "srv ci/cd"
      exposedServerName: 'srv',
      serverTags: ['ci/cd'],
    });
    const serverTruncatedDoc = makeDoc({
      id: 'cachekey:srv_boundary',
      visibleToolName: 'alpha',
      parameterNames: ['x'.repeat(3986)],
      exposedServerName: 'srv',
      serverTags: ['ci/cdX'], // truncates to identical raw "srv ci/cd" but tag is truncated
    });

    // Order 1: prime intact ['ci/cd'], then query truncated ['ci/cdX']
    clearLexicalTokenCache();
    expect(
      scoreLexicalDocuments('ci/cd', [serverIntactDoc, descOnlyPeer]).hits.find(
        (h) => h.id === 'peer:desc_only',
      )?.distinctivePhraseMatch,
    ).toBe(true);
    expect(
      scoreLexicalDocuments('ci/cd', [serverTruncatedDoc, descOnlyPeer]).hits.find(
        (h) => h.id === 'peer:desc_only',
      )?.distinctivePhraseMatch,
    ).toBe(false);

    // Order 2: prime truncated ['ci/cdX'], then query intact ['ci/cd']
    clearLexicalTokenCache();
    expect(
      scoreLexicalDocuments('ci/cd', [serverTruncatedDoc, descOnlyPeer]).hits.find(
        (h) => h.id === 'peer:desc_only',
      )?.distinctivePhraseMatch,
    ).toBe(false);
    expect(
      scoreLexicalDocuments('ci/cd', [serverIntactDoc, descOnlyPeer]).hits.find(
        (h) => h.id === 'peer:desc_only',
      )?.distinctivePhraseMatch,
    ).toBe(true);

    // Same bidirectional check for toolTags at maxDocTextLength boundary
    const toolIntactDoc = makeDoc({
      id: 'cachekey:tool_boundary',
      visibleToolName: 'alpha',
      toolTags: ['ci/cd'], // "alpha ci/cd" = 11 chars
    });
    const toolTruncatedDoc = makeDoc({
      id: 'cachekey:tool_boundary',
      visibleToolName: 'alpha',
      toolTags: ['ci/cdX'], // truncates to "alpha ci/cd" under maxDocTextLength=11
    });

    clearLexicalTokenCache();
    expect(
      scoreLexicalDocuments('ci/cd', [toolIntactDoc, descOnlyPeer], {
        maxDocTextLength: 11,
      }).hits.find((h) => h.id === 'cachekey:tool_boundary')?.distinctivePhraseMatch,
    ).toBe(true);
    expect(
      scoreLexicalDocuments('ci/cd', [toolTruncatedDoc, descOnlyPeer], {
        maxDocTextLength: 11,
      }).hits.find((h) => h.id === 'cachekey:tool_boundary')?.distinctivePhraseMatch,
    ).toBe(false);

    clearLexicalTokenCache();
    expect(
      scoreLexicalDocuments('ci/cd', [toolTruncatedDoc, descOnlyPeer], {
        maxDocTextLength: 11,
      }).hits.find((h) => h.id === 'cachekey:tool_boundary')?.distinctivePhraseMatch,
    ).toBe(false);
    expect(
      scoreLexicalDocuments('ci/cd', [toolIntactDoc, descOnlyPeer], {
        maxDocTextLength: 11,
      }).hits.find((h) => h.id === 'cachekey:tool_boundary')?.distinctivePhraseMatch,
    ).toBe(true);

    // Spaced single tag ['ci cd'] vs two separate tags ['ci', 'cd'] must never collide in cache
    const spacedPeer = makeDoc({
      id: 'peer:spaced_desc',
      visibleToolName: 'plain_runner',
      description: 'Runs ci cd scripts for deployment',
    });
    const singleSpacedTagDoc = makeDoc({
      id: 'cachekey:spaced_tag',
      visibleToolName: 'alpha',
      toolTags: ['ci cd'],
    });
    const splitTwoTagsDoc = makeDoc({
      id: 'cachekey:spaced_tag',
      visibleToolName: 'alpha',
      toolTags: ['ci', 'cd'],
    });

    clearLexicalTokenCache();
    expect(
      scoreLexicalDocuments('ci cd', [singleSpacedTagDoc, spacedPeer]).hits.find(
        (h) => h.id === 'cachekey:spaced_tag',
      )?.distinctivePhraseMatch,
    ).toBe(true);
    expect(
      scoreLexicalDocuments('ci cd', [splitTwoTagsDoc, spacedPeer]).hits.find(
        (h) => h.id === 'cachekey:spaced_tag',
      )?.distinctivePhraseMatch,
    ).toBe(false);

    clearLexicalTokenCache();
    expect(
      scoreLexicalDocuments('ci cd', [splitTwoTagsDoc, spacedPeer]).hits.find(
        (h) => h.id === 'cachekey:spaced_tag',
      )?.distinctivePhraseMatch,
    ).toBe(false);
    expect(
      scoreLexicalDocuments('ci cd', [singleSpacedTagDoc, spacedPeer]).hits.find(
        (h) => h.id === 'cachekey:spaced_tag',
      )?.distinctivePhraseMatch,
    ).toBe(true);
  });

  it('enforces LRU byte budget (8 MiB) on lexicalTokenCache even when entry count is well below 2048 (Bug 2)', () => {
    clearLexicalTokenCache();
    const initialStats = getLexicalTokenCacheStats();
    expect(initialStats).toEqual({
      size: 0,
      maxEntries: 2048,
      estimatedBytes: 0,
      maxBytes: 8 * 1024 * 1024,
      hits: 0,
      misses: 0,
    });

    // Write 160 distinct near-maxDocTextLength docs with many unique tokens (~100+ KiB each -> > 16 MiB total)
    for (let i = 0; i < 160; i++) {
      const tokens = Array.from({ length: 320 }, (_, t) => `uniqtok${i}x${t}`).join(' ');
      const doc = makeDoc({
        id: `big:${i}`,
        visibleToolName: `big_tool_${i}`,
        description: tokens.slice(0, 3900),
      });
      scoreLexicalDocuments(`big_tool_${i}`, [doc]);
    }

    const afterStats = getLexicalTokenCacheStats();
    expect(afterStats.estimatedBytes).toBeGreaterThan(0);
    expect(afterStats.estimatedBytes).toBeLessThanOrEqual(afterStats.maxBytes);
    // Byte budget must have evicted older entries well before hitting the 2048 entry cap
    expect(afterStats.size).toBeLessThan(160);
    expect(afterStats.size).toBeGreaterThan(0);

    clearLexicalTokenCache();
    expect(getLexicalTokenCacheStats().estimatedBytes).toBe(0);
    expect(getLexicalTokenCacheStats().size).toBe(0);

    // Flat mode with ownCombinedText !== combinedText and independent own-only tokens past
    // flat tokenBudget must accurately account for unshared ownTermSet string bytes.
    const sharedFlatDoc = makeDoc({
      id: 'flat:shared',
      visibleToolName: 'flat_alpha',
      parameterNames: Array.from({ length: 10 }, (_, i) => `param_${i}`),
      exposedServerName: 'flat_srv',
      description: Array.from({ length: 20 }, (_, i) => `longdescriptiontoken_${i}`).join(' '),
    });
    // Baseline: maxTokensPerDoc=100 so flatTf contains every token in ownTermSet (all strings shared)
    clearLexicalTokenCache();
    scoreLexicalDocuments('flat_alpha', [sharedFlatDoc], {
      mode: 'flat',
      maxTokensPerDoc: 100,
    });
    const allSharedBytes = getLexicalTokenCacheStats().estimatedBytes;

    // Truncated: maxTokensPerDoc=20 cuts flatTokens after 19 parameters so ownTokens retains
    // 15 independent description-only long tokens absent from flatTf; their string bytes must be counted.
    const alphaParams = Array.from(
      { length: 19 },
      (_, i) => `parama${String.fromCharCode(97 + i)}`,
    );
    const independentTokens = Array.from(
      { length: 15 },
      (_, i) => `independentowntoken${String.fromCharCode(97 + i)}extra`,
    );
    const truncatedFlatDoc = makeDoc({
      id: 'flat:truncated',
      visibleToolName: 'flatalpha',
      parameterNames: alphaParams,
      exposedServerName: 'flatsrv',
      description: independentTokens.join(' '),
    });
    const truncatedNoOwnDescDoc = makeDoc({
      id: 'flat:truncated_no_desc',
      visibleToolName: 'flatalpha',
      parameterNames: alphaParams,
      exposedServerName: 'flatsrv',
      description: '',
    });
    clearLexicalTokenCache();
    scoreLexicalDocuments('flatalpha', [truncatedNoOwnDescDoc], {
      mode: 'flat',
      maxTokensPerDoc: 20,
    });
    const noOwnDescBytes = getLexicalTokenCacheStats().estimatedBytes;

    clearLexicalTokenCache();
    scoreLexicalDocuments('flatalpha', [truncatedFlatDoc], {
      mode: 'flat',
      maxTokensPerDoc: 20,
    });
    const withUnsharedOwnBytes = getLexicalTokenCacheStats().estimatedBytes;

    // Exact expected delta:
    // - cacheKey length delta (description text + length digits '0' -> '389', i.e. +2 chars)
    // - descriptionLower (+32 + descLen*2), ownTextLower (+(descLen+1)*2), baseFlatCombinedLower (+(descLen+1)*2)
    // - 15 new Set slots (15 * 24)
    // - 15 independent unshared 25-char token strings (15 * (32 + 25*2) = 1230 bytes)
    const descLen = truncatedFlatDoc.description.length;
    const keyLengthDigitsDelta = String(descLen).length - 1;
    const expectedUnsharedStringBytes = independentTokens.reduce(
      (sum, tok) => sum + 32 + tok.length * 2,
      0,
    );
    const expectedDelta =
      (descLen + keyLengthDigitsDelta) * 2 +
      (32 + descLen * 2) +
      (descLen + 1) * 2 +
      (descLen + 1) * 2 +
      independentTokens.length * 24 +
      expectedUnsharedStringBytes;
    expect(allSharedBytes).toBeGreaterThan(0);
    expect(withUnsharedOwnBytes - noOwnDescBytes).toBe(expectedDelta);

    // Warm hit refreshing LRU recency with slices from large parent strings must preserve
    // cache hits and stable byte accounting without re-inserting un-detached lookup keys.
    clearLexicalTokenCache();
    const warmPrefix = 'warm_lru_marker_0_'.padEnd(64, 'a');
    const cleanDoc = makeDoc({
      id: 'warm:0',
      visibleToolName: 'warm_tool_0',
      description: warmPrefix,
    });
    scoreLexicalDocuments('warm_lru_marker_0', [cleanDoc]);
    const afterPrime = getLexicalTokenCacheStats();
    expect(afterPrime.misses).toBe(1);
    expect(afterPrime.hits).toBe(0);

    const largeParent = Buffer.from(warmPrefix + 'z'.repeat(1_048_576), 'latin1').toString('latin1');
    const slicedDoc = makeDoc({
      id: 'warm:0',
      visibleToolName: 'warm_tool_0',
      description: largeParent.slice(0, 64),
    });
    const warmRes = scoreLexicalDocuments('warm_lru_marker_0', [slicedDoc]);
    expect(warmRes.skipped).toBe(false);
    expect(warmRes.hits[0]?.id).toBe('warm:0');
    const afterWarm = getLexicalTokenCacheStats();
    expect(afterWarm.hits).toBe(1);
    expect(afterWarm.misses).toBe(1);
    expect(afterWarm.size).toBe(afterPrime.size);
    expect(afterWarm.estimatedBytes).toBe(afterPrime.estimatedBytes);
  });

  it('prevents cache key collisions across NFKC-contracting parameter prefixes in both cold/warm orders', () => {
    const baseParams = ['e\u0301'.repeat(10), 'x'.repeat(3974)];
    const docWithoutSecret = makeDoc({
      id: 'srv:x',
      visibleToolName: 'srv-x',
      parameterNames: baseParams,
    });
    const docWithSecret = {
      ...docWithoutSecret,
      parameterNames: [...baseParams, 'secret'],
    };

    clearLexicalTokenCache();
    expect(scoreLexicalDocuments('secret', [docWithoutSecret]).hits).toEqual([]);
    expect(scoreLexicalDocuments('secret', [docWithSecret]).hits.map((h) => h.id)).toEqual(['srv:x']);
    expect(getLexicalTokenCacheStats()).toMatchObject({ hits: 0, misses: 2 });

    clearLexicalTokenCache();
    expect(scoreLexicalDocuments('secret', [docWithSecret]).hits.map((h) => h.id)).toEqual(['srv:x']);
    expect(scoreLexicalDocuments('secret', [docWithoutSecret]).hits).toEqual([]);
    expect(getLexicalTokenCacheStats()).toMatchObject({ hits: 0, misses: 2 });
  });

  it('skips distinctivePhraseMatch evaluation when evaluateLexicalOnly is false while keeping BM25, phrases, exact match, and shared cache', () => {
    const docs: HybridLexicalDocument[] = [
      makeDoc({ id: 'wms:count', visibleToolName: 'start_count', toolTags: ['c++'], description: '发起仓库库存盘点任务' }),
      makeDoc({ id: 'ci:build', visibleToolName: 'getBuildStatus', description: 'Check CI pipeline build status' }),
    ];

    for (const mode of ['fieldWeighted', 'flat'] as const) {
      for (const query of ['库存盘点', 'c++', 'getBuildStatus']) {
        const def = scoreLexicalDocuments(query, docs, { mode });
        const explicitTrue = scoreLexicalDocuments(query, docs, { mode, evaluateLexicalOnly: true });
        const explicitFalse = scoreLexicalDocuments(query, docs, { mode, evaluateLexicalOnly: false });
        expect(def.hits.length).toBeGreaterThan(0);
        expect(explicitTrue.hits).toEqual(def.hits);
        expect(explicitFalse.hits).toEqual(
          def.hits.map((hit) => ({ ...hit, distinctivePhraseMatch: false })),
        );
      }
      expect(scoreLexicalDocuments('c++', docs, { mode, evaluateLexicalOnly: false }).hits[0].matchedTerms).toContain('c++');
      expect(scoreLexicalDocuments('getBuildStatus', docs, { mode, evaluateLexicalOnly: false }).hits[0].exactVisibleNameMatch).toBe(true);
    }

    clearLexicalTokenCache();
    expect(scoreLexicalDocuments('库存盘点', docs, { evaluateLexicalOnly: false }).hits[0].distinctivePhraseMatch).toBe(false);
    const statsAfterFalse = getLexicalTokenCacheStats();
    expect(scoreLexicalDocuments('库存盘点', docs).hits[0].distinctivePhraseMatch).toBe(true);
    expect(getLexicalTokenCacheStats()).toMatchObject({
      hits: statsAfterFalse.hits + docs.length,
      misses: statsAfterFalse.misses,
    });
  });
});

describe('fuseHybridCandidates', () => {
  const makeHit = (
    id: string,
    lexicalScore: number,
    opts?: { exact?: boolean; distinctive?: boolean },
  ): LexicalSearchHit => ({
    id,
    lexicalScore,
    exactVisibleNameMatch: opts?.exact ?? false,
    distinctivePhraseMatch: opts?.distinctive ?? false,
    matchedTerms: ['term'],
  });

  it('matches exact hand-computed RRF for Option A (rerank) and never adds IDs outside vectorIds', () => {
    const vectorIds = ['A', 'B', 'C'];
    const lexicalHits = [
      makeHit('B', 5.0, { distinctive: true }),
      makeHit('D', 4.0, { exact: true, distinctive: true }),
      makeHit('A', 3.0, { distinctive: true }),
    ];

    const fused = fuseHybridCandidates({
      vectorIds,
      lexicalHits,
      mode: 'rerank',
      rrfK: 60,
    });

    expect(fused.map((c) => c.id)).toEqual(['A', 'B', 'C']);
    expect(fused[0]).toEqual({
      id: 'A',
      rrfScore: 1 / 61 + 1 / 62,
      matchSource: 'hybrid',
      vectorRank: 1,
      lexicalRank: 2,
    });
    expect(fused[1]).toEqual({
      id: 'B',
      rrfScore: 1 / 62 + 1 / 61,
      matchSource: 'hybrid',
      vectorRank: 2,
      lexicalRank: 1,
    });
    expect(fused[2]).toEqual({
      id: 'C',
      rrfScore: 1 / 63,
      matchSource: 'vector',
      vectorRank: 3,
    });
  });

  it('matches exact hand-computed RRF for Option B (union) when lexical-only candidate is eligible', () => {
    const vectorIds = ['A', 'B', 'C'];
    const lexicalHits = [
      makeHit('B', 5.0, { distinctive: true }),
      makeHit('D', 4.0, { distinctive: true }),
      makeHit('A', 3.0, { distinctive: true }),
    ];

    const fused = fuseHybridCandidates({
      vectorIds,
      lexicalHits,
      mode: 'union',
      allowLexicalOnly: true,
      rrfK: 60,
      minLexicalOnlyScore: 1.0,
    });

    expect(fused.map((c) => c.id)).toEqual(['B', 'A', 'D', 'C']);
    expect(fused[0]).toEqual({
      id: 'B',
      rrfScore: 1 / 62 + 1 / 61,
      matchSource: 'hybrid',
      vectorRank: 2,
      lexicalRank: 1,
    });
    expect(fused[1]).toEqual({
      id: 'A',
      rrfScore: 1 / 61 + 1 / 63,
      matchSource: 'hybrid',
      vectorRank: 1,
      lexicalRank: 3,
    });
    expect(fused[2]).toEqual({
      id: 'D',
      rrfScore: 1 / 62,
      matchSource: 'lexical',
      lexicalRank: 2,
    });
    expect(fused[3]).toEqual({
      id: 'C',
      rrfScore: 1 / 63,
      matchSource: 'vector',
      vectorRank: 3,
    });
  });

  it('enforces Option B admission gates, deduplicates inputs, and applies deterministic tie-breaks', () => {
    const fused = fuseHybridCandidates({
      vectorIds: ['V1', 'V1', 'V2'],
      lexicalHits: [
        makeHit('NOISE_GENERIC', 10.0, { exact: false, distinctive: false }),
        makeHit('LOW_SCORE_PHRASE', 0.5, { exact: false, distinctive: true }),
        makeHit('EXACT_LOW_SCORE', 0.4, { exact: true, distinctive: false }),
        makeHit('V2', 2.0),
        makeHit('V2', 1.0),
      ],
      mode: 'union',
      allowLexicalOnly: true,
      minLexicalOnlyScore: 1.0,
    });

    const ids = fused.map((c) => c.id);
    expect(ids).not.toContain('NOISE_GENERIC');
    expect(ids).not.toContain('LOW_SCORE_PHRASE');
    expect(ids).toContain('EXACT_LOW_SCORE');
    expect(ids.filter((id) => id === 'V1')).toHaveLength(1);
    expect(ids.filter((id) => id === 'V2')).toHaveLength(1);

    // When allowLexicalOnly is false in union mode, no lexical-only items join
    const noLexOnly = fuseHybridCandidates({
      vectorIds: ['A'],
      lexicalHits: [makeHit('D', 5.0, { exact: true, distinctive: true }), makeHit('A', 2.0)],
      mode: 'union',
      allowLexicalOnly: false,
    });
    expect(noLexOnly.map((c) => c.id)).toEqual(['A']);

    // Pure lexical tie-break by lexicalRank then id ASC when vectorIds is empty
    const lexOnlyTie = fuseHybridCandidates({
      vectorIds: [],
      lexicalHits: [
        makeHit('srv:b', 3.0, { exact: true }),
        makeHit('srv:a', 2.0, { exact: true }),
        makeHit('srv:bad_nan', Number.NaN, { exact: true }),
        makeHit('srv:bad_zero', 0, { exact: true }),
      ],
      mode: 'union',
      allowLexicalOnly: true,
    });
    expect(lexOnlyTie.map((c) => c.id)).toEqual(['srv:b', 'srv:a']);
    expect(lexOnlyTie.every((c) => Number.isFinite(c.rrfScore) && c.rrfScore > 0)).toBe(true);
  });

  it('integrates scoreLexicalDocuments into fuseHybridCandidates union mode, admitting distinctive phrases and blocking generic verbs', () => {
    const docs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'wms:inventory_count',
        visibleToolName: 'start_inventory_count',
        description: '发起仓库库存盘点并生成差异单',
        exposedServerName: 'wms',
      }),
      makeDoc({
        id: 'crm:query_customer',
        visibleToolName: 'query_customer',
        description: '支持查询客户基础信息',
        exposedServerName: 'crm',
      }),
      makeDoc({
        id: 'erp:vector_only_doc',
        visibleToolName: 'erp_summary',
        description: 'Enterprise monthly summary report',
        exposedServerName: 'erp',
      }),
    ];

    const distinctiveLex = scoreLexicalDocuments('库存盘点', docs);
    expect(distinctiveLex.skipped).toBe(false);

    const fusedDistinctive = fuseHybridCandidates({
      vectorIds: ['erp:vector_only_doc'],
      lexicalHits: distinctiveLex.hits,
      mode: 'union',
      allowLexicalOnly: true,
    });
    expect(fusedDistinctive.map((c) => c.id)).toContain('wms:inventory_count');
    expect(
      fusedDistinctive.find((c) => c.id === 'wms:inventory_count')?.matchSource,
    ).toBe('lexical');

    const genericLex = scoreLexicalDocuments('查询', docs);
    expect(genericLex.skipped).toBe(false);
    expect(genericLex.hits.length).toBeGreaterThan(0);

    const fusedGeneric = fuseHybridCandidates({
      vectorIds: ['erp:vector_only_doc'],
      lexicalHits: genericLex.hits,
      mode: 'union',
      allowLexicalOnly: true,
    });
    expect(fusedGeneric.map((c) => c.id)).toEqual(['erp:vector_only_doc']);
  });

  it('boosts admitted unique exactVisibleNameMatch candidates ahead of ordinary RRF candidates by default and respects mode/flag boundaries', () => {
    // Option A (rerank): unique exact visible name inside vectorIds is promoted to rank 1
    // ahead of a higher-vector-rank non-exact candidate
    const rerankHits = [
      makeHit('A', 6.0, { distinctive: true }),
      makeHit('B', 4.0, { exact: true, distinctive: true }),
    ];
    const boostedRerank = fuseHybridCandidates({
      vectorIds: ['A', 'B', 'C'],
      lexicalHits: rerankHits,
      mode: 'rerank',
    });
    expect(boostedRerank.map((c) => c.id)).toEqual(['B', 'A', 'C']);

    // boostExactVisibleName: false restores pure RRF ordering
    const unboostedRerank = fuseHybridCandidates({
      vectorIds: ['A', 'B', 'C'],
      lexicalHits: rerankHits,
      mode: 'rerank',
      boostExactVisibleName: false,
    });
    expect(unboostedRerank.map((c) => c.id)).toEqual(['A', 'B', 'C']);

    // Option A still excludes exact visible name outside vectorIds even when boostExactVisibleName: true
    const excludedOutsideVector = fuseHybridCandidates({
      vectorIds: ['A', 'B'],
      lexicalHits: [
        makeHit('OUTSIDE_EXACT', 10.0, { exact: true, distinctive: true }),
        makeHit('A', 3.0),
      ],
      mode: 'rerank',
      boostExactVisibleName: true,
    });
    expect(excludedOutsideVector.map((c) => c.id)).toEqual(['A', 'B']);

    // Option B (union with allowLexicalOnly: true): admitted unique exact visible name is promoted to rank 1
    const boostedUnion = fuseHybridCandidates({
      vectorIds: ['A', 'B'],
      lexicalHits: [
        makeHit('A', 6.0, { distinctive: true }),
        makeHit('EXACT_ONLY', 2.0, { exact: true, distinctive: true }),
      ],
      mode: 'union',
      allowLexicalOnly: true,
    });
    expect(boostedUnion.map((c) => c.id)).toEqual(['EXACT_ONLY', 'A', 'B']);

    const unboostedUnion = fuseHybridCandidates({
      vectorIds: ['A', 'B'],
      lexicalHits: [
        makeHit('A', 6.0, { distinctive: true }),
        makeHit('EXACT_ONLY', 2.0, { exact: true, distinctive: true }),
      ],
      mode: 'union',
      allowLexicalOnly: true,
      boostExactVisibleName: false,
    });
    expect(unboostedUnion.map((c) => c.id)).toEqual(['A', 'B', 'EXACT_ONLY']);

    // Duplicate bare tool names have exactVisibleNameMatch=false from scorer and are NOT boosted
    const dupDocs: HybridLexicalDocument[] = [
      makeDoc({
        id: 'inventory:search_documents',
        visibleToolName: 'search_documents',
        description: 'Search warehouse docs',
        exposedServerName: 'inventory',
      }),
      makeDoc({
        id: 'billing:search_documents',
        visibleToolName: 'search_documents',
        description: 'Search billing docs',
        exposedServerName: 'billing',
      }),
      makeDoc({
        id: 'erp:top_vector',
        visibleToolName: 'erp_overview',
        description: 'General overview',
        exposedServerName: 'erp',
      }),
    ];
    const dupLex = scoreLexicalDocuments('search_documents', dupDocs);
    expect(dupLex.hits.map((h) => h.id)).toEqual([
      'billing:search_documents',
      'inventory:search_documents',
    ]);
    expect(dupLex.hits.every((h) => h.exactVisibleNameMatch === false)).toBe(true);

    // Duplicate bare names must produce identical ordering with boost on vs off
    // and must NOT be promoted ahead of a higher-RRF non-exact candidate
    const dupLexWithTop = [makeHit('erp:top_vector', 10.0), ...dupLex.hits];
    const dupFusedBoostOn = fuseHybridCandidates({
      vectorIds: ['erp:top_vector', 'inventory:search_documents', 'billing:search_documents'],
      lexicalHits: dupLexWithTop,
      mode: 'rerank',
      boostExactVisibleName: true,
    });
    const dupFusedBoostOff = fuseHybridCandidates({
      vectorIds: ['erp:top_vector', 'inventory:search_documents', 'billing:search_documents'],
      lexicalHits: dupLexWithTop,
      mode: 'rerank',
      boostExactVisibleName: false,
    });
    expect(dupFusedBoostOn).toEqual(dupFusedBoostOff);
    expect(dupFusedBoostOn[0].id).toBe('erp:top_vector');

    // Union mode with allowLexicalOnly=false or omitted must NOT boost an in-vector exact match
    const tiedUnionHits = [makeHit('B', 5.0, { exact: true }), makeHit('A', 3.0)];
    const unionBoostBlockedFalse = fuseHybridCandidates({
      vectorIds: ['A', 'B'],
      lexicalHits: tiedUnionHits,
      mode: 'union',
      allowLexicalOnly: false,
    });
    expect(unionBoostBlockedFalse.map((c) => c.id)).toEqual(['A', 'B']);

    const unionBoostBlockedOmitted = fuseHybridCandidates({
      vectorIds: ['A', 'B'],
      lexicalHits: tiedUnionHits,
      mode: 'union',
    });
    expect(unionBoostBlockedOmitted.map((c) => c.id)).toEqual(['A', 'B']);

    const unionBoostAllowed = fuseHybridCandidates({
      vectorIds: ['A', 'B'],
      lexicalHits: tiedUnionHits,
      mode: 'union',
      allowLexicalOnly: true,
    });
    expect(unionBoostAllowed.map((c) => c.id)).toEqual(['B', 'A']);
  });

  it('prefers full unique visible name equality over substring containment boosts', () => {
    const docs = ['srv-orders', 'srv-orders.list'].map((id) =>
      makeDoc({ id, visibleToolName: id }),
    );
    const lexical = scoreLexicalDocuments('srv-orders.list', docs);
    expect(lexical.hits.find((h) => h.id === 'srv-orders.list')?.exactVisibleNameMatch).toBe(true);
    expect(lexical.hits.find((h) => h.id === 'srv-orders')?.exactVisibleNameMatch).toBe(false);

    const reranked = fuseHybridCandidates({
      vectorIds: ['srv-orders', 'srv-orders.list'],
      lexicalHits: lexical.hits,
      mode: 'rerank',
    });
    expect(reranked.map((c) => c.id)).toEqual(['srv-orders.list', 'srv-orders']);

    const dupFullDocs = [
      makeDoc({ id: 'srv-orders', visibleToolName: 'srv-orders' }),
      ...['a', 'b'].map((k) => makeDoc({ id: `${k}:list`, visibleToolName: 'srv-orders.list' })),
    ];
    const duplicates = scoreLexicalDocuments('srv-orders.list', dupFullDocs);
    expect(duplicates.hits.map((h) => h.exactVisibleNameMatch)).toEqual([false, false, false]);

    const subOnlyLex = scoreLexicalDocuments('帮我看下 srv-orders', docs);
    expect(subOnlyLex.hits.find((h) => h.id === 'srv-orders')?.exactVisibleNameMatch).toBe(true);
    expect(subOnlyLex.hits.find((h) => h.id === 'srv-orders.list')?.exactVisibleNameMatch).toBe(false);
  });

  it('breaks equal BM25 score ties by vector order in rerank while keeping union contract unchanged', () => {
    const vectorIds = ['srv-z', 'srv-a', 'srv-b'];
    const docs = vectorIds.map((id) =>
      makeDoc({ id, visibleToolName: id, exposedServerName: 'erp', serverTags: ['finance'] }),
    );
    const lexical = scoreLexicalDocuments('finance', docs);
    expect(lexical.hits.map((h) => h.id)).toEqual(['srv-a', 'srv-b', 'srv-z']);
    expect(new Set(lexical.hits.map((h) => h.lexicalScore)).size).toBe(1);

    const reranked = fuseHybridCandidates({ vectorIds, lexicalHits: lexical.hits, mode: 'rerank' });
    expect(reranked.map((c) => c.id)).toEqual(vectorIds);
    expect(reranked.map((c) => c.lexicalRank)).toEqual([1, 2, 3]);

    const higherScoreLex = scoreLexicalDocuments(
      'finance',
      docs.map((doc) => (doc.id === 'srv-b' ? { ...doc, toolTags: ['finance'] } : doc)),
    );
    const rerankedWithHigher = fuseHybridCandidates({
      vectorIds,
      lexicalHits: higherScoreLex.hits,
      mode: 'rerank',
    });
    expect(rerankedWithHigher.find((c) => c.id === 'srv-b')?.lexicalRank).toBe(1);
    expect(rerankedWithHigher.map((c) => c.id)).toEqual(['srv-z', 'srv-b', 'srv-a']);

    const unioned = fuseHybridCandidates({
      vectorIds,
      lexicalHits: lexical.hits,
      mode: 'union',
      allowLexicalOnly: true,
    });
    expect(unioned.find((c) => c.id === 'srv-a')?.lexicalRank).toBe(1);
    expect(unioned.find((c) => c.id === 'srv-b')?.lexicalRank).toBe(2);
    expect(unioned.find((c) => c.id === 'srv-z')?.lexicalRank).toBe(3);
  });
});
