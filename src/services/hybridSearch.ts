export interface HybridLexicalDocument {
  id: string;
  visibleToolName: string;
  toolTags: string[];
  description: string;
  exposedServerName: string;
  serverDescription?: string;
  serverTags: string[];
  parameterNames: string[];
}

interface LexicalScoringOptions {
  maxQueryLength?: number;
  maxDocTextLength?: number;
  maxTokensPerDoc?: number;
  maxTotalWorkUnits?: number;
}

export interface LexicalSearchHit {
  id: string;
  lexicalScore: number;
  exactVisibleNameMatch: boolean;
}

export interface LexicalSearchResult {
  hits: LexicalSearchHit[];
  skipped: boolean;
  skipReason?: 'empty_query' | 'empty_corpus' | 'no_valid_terms' | 'budget_exceeded';
}

interface WordSegment {
  segment: string;
  isWordLike?: boolean;
}

interface WordSegmenter {
  segment(input: string): Iterable<WordSegment>;
}

const DEFAULT_K1 = 1.2;
const DEFAULT_B = 0.75;
const DEFAULT_MAX_QUERY_LENGTH = 2000;
const DEFAULT_MAX_QUERY_TOKENS = 256;
const DEFAULT_MAX_DOC_TEXT_LENGTH = 4000;
const DEFAULT_MAX_TOKENS_PER_DOC = 12000;
const DEFAULT_MAX_TOTAL_WORK_UNITS = 4_000_000;
const DEFAULT_RRF_K = 60;
const MAX_TOKEN_CACHE_ENTRIES = 2048;
const MAX_TOKEN_CACHE_BYTES = 8 * 1024 * 1024;

const DEFAULT_FIELD_WEIGHTS = {
  nameAndToolTags: 5,
  description: 3,
  serverAndInheritedTags: 2,
  parameters: 1,
} as const;

const HAN_CHAR_RE = /\p{Script=Han}/u;
const PURE_HAN_MULTI_CHAR_RE = /^\p{Script=Han}{2,}$/u;
const LATIN_OR_DIGIT_OR_MARK_RE = /^[\p{Script=Latin}\p{Nd}\p{M}]$/u;
const LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/;
const IDENTIFIER_BOUNDARY_CHAR_RE = /^[a-z0-9_-]$/;
const PURE_DIGITS_RE = /^[0-9]+$/;

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x80) {
      return true;
    }
  }
  return false;
}

// Pure English/Chinese function words and question fillers excluded from BM25 scoring and doc length.
const BM25_STOP_TERMS = new Set<string>([
  'a', 'an', 'the', 'and', 'or', 'for', 'of', 'to', 'in', 'on', 'at', 'by', 'is', 'are', 'was',
  'be', 'it', 'its', 'my', 'me', 'we', 'you', 'your', 'this', 'that', 'with', 'from', 'as', 'into',
  'how', 'what', 'which', 'where', 'when', 'why', 'who', 'can', 'could', 'should', 'would',
  'please', 'do', 'does',
  '的', '了', '和', '与', '及', '或', '在', '是', '有', '就', '都', '而', '也', '很', '把', '被',
  '给', '对', '从', '到', '向', '按', '将', '这', '那', '哪', '些', '个', '份', '种', '款', '怎么',
  '怎样', '如何', '什么', '哪个', '哪些', '这些', '那些', '可以', '应该', '需要', '请', '帮', '我', '你', '他',
  '她', '它', '们', '吗', '呢', '吧', '啊', '一下', '讲', '该', '有哪', '哪份',
]);

// Standalone CJK function segments that break sliding bigrams so conjunctions/fillers
// (e.g. "和", "的", "了", "哪", "份", "讲", "该") never bridge adjacent content words into spurious bigrams.
// Characters like "对" ("对账"), "在" ("在线"), "到" ("到货") remain in BM25_STOP_TERMS as standalone
// unigrams but do not split bigrams so compound business phrases stay intact.
const BM25_CJK_BIGRAM_BREAK_SEGMENTS = new Set<string>([
  '的', '了', '和', '与', '及', '或', '是', '就', '都', '而', '也', '很', '把', '被', '给', '这',
  '那', '哪', '些', '个', '份', '种', '款', '怎么', '怎样', '如何', '什么', '哪个', '哪些', '这些', '那些', '可以',
  '应该', '需要', '请', '帮', '我', '你', '他', '她', '它', '们', '吗', '呢', '吧', '啊', '一下',
  '讲', '该', '有哪', '哪份',
]);

// Multi-character pure Han stop terms indexed by leading code point (longest-first) for
// longest-match fallback segmentation when Intl.Segmenter is unavailable.
const BM25_MULTI_CHAR_HAN_STOP_BY_FIRST_CHAR = (() => {
  const index = new Map<string, (readonly string[])[]>();
  const terms = Array.from(new Set([...BM25_STOP_TERMS, ...BM25_CJK_BIGRAM_BREAK_SEGMENTS]))
    .filter((term) => PURE_HAN_MULTI_CHAR_RE.test(term))
    .map((term) => Array.from(term))
    .sort((a, b) => b.length - a.length);
  for (const termChars of terms) {
    const first = termChars[0];
    const bucket = index.get(first);
    if (bucket) {
      bucket.push(termChars);
    } else {
      index.set(first, [termChars]);
    }
  }
  return index;
})();

// Generic action verbs and common terms cannot promote a substring match.
const GENERIC_TERMS = new Set<string>([
  'get',
  'list',
  'search',
  'find',
  'create',
  'update',
  'delete',
  'query',
  'check',
  'fetch',
  'read',
  'write',
  'run',
  'upload',
  'download',
  'tool',
  'tools',
  'document',
  'documents',
  'doc',
  'docs',
  'item',
  'items',
  'info',
  'data',
  'status',
  'file',
  'files',
  'record',
  'records',
  'result',
  'results',
  'helper',
  'service',
  'server',
  'resource',
  'resources',
  'object',
  'objects',
  'value',
  'values',
  'content',
  'contents',
  'text',
  'name',
  'id',
  'ids',
  'type',
  'config',
  'setting',
  'settings',
  'a',
  'an',
  'the',
  'and',
  'or',
  'for',
  'of',
  'to',
  'in',
  'on',
  'at',
  'by',
  'is',
  'be',
  'it',
  'my',
  'me',
  '查',
  '查询',
  '查看',
  '获取',
  '搜索',
  '查找',
  '创建',
  '删除',
  '修改',
  '更新',
  '上传',
  '下载',
  '执行',
  '运行',
  '看',
  '的',
  '了',
  '和',
  '与',
  '在',
  '是',
  '请',
  '帮',
  '我',
  '一下',
]);

function createWordSegmenter(): WordSegmenter | null {
  try {
    const SegmenterCtor = (
      Intl as {
        Segmenter?: new (
          locales?: string | string[],
          options?: { granularity: 'word' },
        ) => WordSegmenter;
      }
    ).Segmenter;
    if (typeof SegmenterCtor !== 'function') {
      return null;
    }
    return new SegmenterCtor(undefined, { granularity: 'word' });
  } catch {
    return null;
  }
}

const activeWordSegmenter = createWordSegmenter();

function detachSlicedString(text: string): string {
  if (text.length === 0) {
    return '';
  }
  // Copy into a fresh UTF-16LE buffer so V8 SlicedString cannot pin oversized parent strings in cache.
  return Buffer.from(text, 'utf16le').toString('utf16le');
}

function sliceSafeUtf16(text: string, maxLength: number): string {
  if (maxLength <= 0) {
    return '';
  }
  if (text.length <= maxLength) {
    return text;
  }
  const lastCodeUnit = text.charCodeAt(maxLength - 1);
  // Avoid splitting a UTF-16 high surrogate from its trailing low surrogate.
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff
    ? text.slice(0, maxLength - 1)
    : text.slice(0, maxLength);
}

function normalizeNfkcFast(text: string): string {
  return hasNonAscii(text) ? text.normalize('NFKC') : text;
}

function normalizeAndTruncateField(raw: string, budget: number): string {
  if (budget <= 0 || raw.length === 0) {
    return '';
  }
  const boundedRaw = raw.length > budget ? sliceSafeUtf16(raw, budget) : raw;
  const normalized = normalizeNfkcFast(boundedRaw);
  return normalized.length > budget ? sliceSafeUtf16(normalized, budget) : normalized;
}

function normalizeComparable(text: string): string {
  if (!hasNonAscii(text)) {
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return '';
    }
    return /\s/.test(trimmed) ? trimmed.replace(/\s+/g, ' ').toLowerCase() : trimmed.toLowerCase();
  }
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function isAsciiAlnum(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_ALNUM_RE.test(ch);
}

function containsPhraseWithAsciiBoundary(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || haystackLower.length < needleLower.length) {
    return false;
  }
  const checkStart = isAsciiAlnum(needleLower[0]);
  const checkEnd = isAsciiAlnum(needleLower[needleLower.length - 1]);

  let pos = 0;
  while (pos <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) {
      return false;
    }
    const before = idx > 0 ? haystackLower[idx - 1] : undefined;
    const after =
      idx + needleLower.length < haystackLower.length
        ? haystackLower[idx + needleLower.length]
        : undefined;
    if ((!checkStart || !isAsciiAlnum(before)) && (!checkEnd || !isAsciiAlnum(after))) {
      return true;
    }
    pos = idx + 1;
  }
  return false;
}

function containsIdentifierBounded(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || haystackLower.length < needleLower.length) {
    return false;
  }
  const hasAsciiAlnum = /[a-z0-9]/.test(needleLower);
  if (!hasAsciiAlnum) {
    const chars = Array.from(needleLower);
    const hanCount = chars.filter((ch) => HAN_CHAR_RE.test(ch)).length;
    // Pure non-ASCII/CJK names require at least 3 chars (or 3 Han chars) for substring containment;
    // shorter names still match via exact equality in the caller.
    if ((hanCount > 0 && hanCount < 3) || chars.length < 3) {
      return false;
    }
  }

  let pos = 0;
  while (pos <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) {
      return false;
    }
    if (!hasAsciiAlnum) {
      return true;
    }
    const before = idx > 0 ? haystackLower[idx - 1] : undefined;
    const after =
      idx + needleLower.length < haystackLower.length
        ? haystackLower[idx + needleLower.length]
        : undefined;
    const beforeOk = before === undefined || !IDENTIFIER_BOUNDARY_CHAR_RE.test(before);
    const afterOk = after === undefined || !IDENTIFIER_BOUNDARY_CHAR_RE.test(after);
    if (beforeOk && afterOk) {
      return true;
    }
    pos = idx + 1;
  }
  return false;
}

function splitIdentifierSpan(span: string): string[] {
  const result: string[] = [];
  const seenInSpan = new Set<string>();

  const add = (token: string): void => {
    const lower = token.toLowerCase();
    if (!lower || seenInSpan.has(lower)) {
      return;
    }
    seenInSpan.add(lower);
    result.push(lower);
  };

  // Preserve the full visible identifier before splitting boundaries.
  add(span);

  const segments = span.split(/[_-]+/);
  for (const segment of segments) {
    if (!segment) {
      continue;
    }
    // Split camelCase, acronym, and letter-digit boundaries before lowercasing.
    const split = segment
      .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Za-z])([0-9])/g, '$1 $2')
      .replace(/([0-9])([A-Za-z])/g, '$1 $2');
    for (const part of split.split(' ')) {
      add(part);
    }
  }

  return result;
}

function emitChunkBigrams(chunkChars: string[], seenInRun: Set<string>, result: string[]): void {
  if (chunkChars.length < 2) {
    return;
  }
  for (let i = 0; i < chunkChars.length - 1; i++) {
    const c1 = chunkChars[i];
    const c2 = chunkChars[i + 1];
    const bigram = c1 + c2;
    if (seenInRun.has(bigram)) {
      continue;
    }
    if (BM25_STOP_TERMS.has(bigram) || (BM25_STOP_TERMS.has(c1) && BM25_STOP_TERMS.has(c2))) {
      continue;
    }
    seenInRun.add(bigram);
    result.push(bigram);
  }
}

function segmentHanRun(chars: string[], enableBigrams: boolean): string[] {
  const runText = chars.join('');
  const result: string[] = [];
  const seenInRun = new Set<string>();
  const segments: string[] = [];

  if (activeWordSegmenter) {
    for (const seg of activeWordSegmenter.segment(runText)) {
      if (!seg.isWordLike) {
        continue;
      }
      const token = seg.segment.trim();
      if (!token) {
        continue;
      }
      segments.push(token);
      if (!BM25_STOP_TERMS.has(token)) {
        result.push(token);
        seenInRun.add(token);
      }
    }
  } else {
    // Fallback without Intl.Segmenter: longest-match multi-char Han stop terms so they are excluded
    // and break sliding bigrams cleanly before falling back to single Han characters.
    let idx = 0;
    while (idx < chars.length) {
      const candidates = BM25_MULTI_CHAR_HAN_STOP_BY_FIRST_CHAR.get(chars[idx]);
      let matchedStop: string | undefined;
      let matchedLen = 0;
      if (candidates) {
        for (const candidate of candidates) {
          if (idx + candidate.length > chars.length) {
            continue;
          }
          let allMatch = true;
          for (let k = 1; k < candidate.length; k++) {
            if (chars[idx + k] !== candidate[k]) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            matchedStop = candidate.join('');
            matchedLen = candidate.length;
            break;
          }
        }
      }
      if (matchedStop !== undefined) {
        segments.push(matchedStop);
        idx += matchedLen;
        continue;
      }
      const ch = chars[idx];
      segments.push(ch);
      if (!BM25_STOP_TERMS.has(ch)) {
        result.push(ch);
        seenInRun.add(ch);
      }
      idx++;
    }
  }

  if (enableBigrams && chars.length >= 2) {
    // Split sliding bigrams on standalone stop/filler segments while preserving compound phrases.
    let chunkChars: string[] = [];
    for (const seg of segments) {
      if (BM25_CJK_BIGRAM_BREAK_SEGMENTS.has(seg)) {
        emitChunkBigrams(chunkChars, seenInRun, result);
        chunkChars = [];
        continue;
      }
      for (const ch of seg) {
        chunkChars.push(ch);
      }
    }
    emitChunkBigrams(chunkChars, seenInRun, result);
  }

  return result;
}

function segmentOtherWordRun(runText: string): string[] {
  if (activeWordSegmenter) {
    const tokens: string[] = [];
    for (const seg of activeWordSegmenter.segment(runText)) {
      if (!seg.isWordLike) {
        continue;
      }
      const lower = seg.segment.trim().toLowerCase();
      if (lower && LETTER_OR_NUMBER_RE.test(lower)) {
        tokens.push(lower);
      }
    }
    if (tokens.length > 0) {
      return tokens;
    }
  }
  const lower = runText.toLowerCase();
  return LETTER_OR_NUMBER_RE.test(lower) ? [lower] : [];
}

function isAsciiAlnumCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
}

function isIdentifierConnectorCode(code: number): boolean {
  return code === 0x2d || code === 0x5f;
}

function readCodePointString(text: string, index: number): { ch: string; nextIndex: number } {
  const code = text.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const nextCode = text.charCodeAt(index + 1);
    if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      return { ch: text.slice(index, index + 2), nextIndex: index + 2 };
    }
  }
  return { ch: text[index], nextIndex: index + 1 };
}

function isLatinOrDigitOrMarkAt(
  text: string,
  index: number,
): { match: boolean; nextIndex: number } {
  const code = text.charCodeAt(index);
  if (code < 0x80) {
    return { match: isAsciiAlnumCode(code), nextIndex: index + 1 };
  }
  const { ch, nextIndex } = readCodePointString(text, index);
  return { match: LATIN_OR_DIGIT_OR_MARK_RE.test(ch), nextIndex };
}

function scanIdentifierSpanEnd(text: string, startAfterFirst: number): number {
  const len = text.length;
  let i = startAfterFirst;
  while (i < len) {
    const nextCode = text.charCodeAt(i);
    if (nextCode < 0x80) {
      if (isAsciiAlnumCode(nextCode)) {
        i++;
        continue;
      }
      if (isIdentifierConnectorCode(nextCode)) {
        let lookahead = i;
        while (lookahead < len && isIdentifierConnectorCode(text.charCodeAt(lookahead))) {
          lookahead++;
        }
        if (lookahead < len && isLatinOrDigitOrMarkAt(text, lookahead).match) {
          i = lookahead;
          continue;
        }
      }
      break;
    }
    const nonAsciiCheck = isLatinOrDigitOrMarkAt(text, i);
    if (nonAsciiCheck.match) {
      i = nonAsciiCheck.nextIndex;
      continue;
    }
    break;
  }
  return i;
}

interface TokenizeOptions {
  maxTokens?: number;
  enableBigrams?: boolean;
  alreadyNormalized?: boolean;
}

export function tokenizeText(text: string, options?: TokenizeOptions): string[] {
  const enableBigrams = options?.enableBigrams !== false;
  const maxTokens = options?.maxTokens;
  const normalized = options?.alreadyNormalized ? text : normalizeNfkcFast(text);
  const tokens: string[] = [];
  const pushToken = (token: string): boolean => {
    if (BM25_STOP_TERMS.has(token)) {
      return true;
    }
    if (maxTokens !== undefined && tokens.length >= maxTokens) {
      return false;
    }
    tokens.push(token);
    return true;
  };

  const len = normalized.length;
  let i = 0;

  while (i < len) {
    const code = normalized.charCodeAt(i);

    if (code < 0x80) {
      if (isAsciiAlnumCode(code)) {
        const start = i;
        i = scanIdentifierSpanEnd(normalized, i + 1);
        for (const token of splitIdentifierSpan(normalized.slice(start, i))) {
          if (!pushToken(token)) {
            return tokens;
          }
        }
        continue;
      }
      i++;
      continue;
    }

    const { ch, nextIndex } = readCodePointString(normalized, i);

    if (HAN_CHAR_RE.test(ch)) {
      const hanChars: string[] = [ch];
      i = nextIndex;
      while (i < len) {
        if (normalized.charCodeAt(i) < 0x80) {
          break;
        }
        const nextCp = readCodePointString(normalized, i);
        if (!HAN_CHAR_RE.test(nextCp.ch)) {
          break;
        }
        hanChars.push(nextCp.ch);
        i = nextCp.nextIndex;
      }
      for (const token of segmentHanRun(hanChars, enableBigrams)) {
        if (!pushToken(token)) {
          return tokens;
        }
      }
      continue;
    }

    if (LATIN_OR_DIGIT_OR_MARK_RE.test(ch)) {
      const start = i;
      i = scanIdentifierSpanEnd(normalized, nextIndex);
      const span = normalized.slice(start, i);
      if (LETTER_OR_NUMBER_RE.test(span)) {
        for (const token of splitIdentifierSpan(span)) {
          if (!pushToken(token)) {
            return tokens;
          }
        }
      }
      continue;
    }

    if (LETTER_OR_NUMBER_RE.test(ch)) {
      const start = i;
      i = nextIndex;
      while (i < len) {
        if (normalized.charCodeAt(i) < 0x80) {
          break;
        }
        const nextCp = readCodePointString(normalized, i);
        if (
          HAN_CHAR_RE.test(nextCp.ch) ||
          LATIN_OR_DIGIT_OR_MARK_RE.test(nextCp.ch) ||
          !LETTER_OR_NUMBER_RE.test(nextCp.ch)
        ) {
          break;
        }
        i = nextCp.nextIndex;
      }
      for (const token of segmentOtherWordRun(normalized.slice(start, i))) {
        if (!pushToken(token)) {
          return tokens;
        }
      }
      continue;
    }

    i = nextIndex;
  }

  return tokens;
}

export function tokenizeQuery(normalizedQuery: string): string[] {
  return [...new Set(tokenizeText(normalizedQuery, { alreadyNormalized: true }))];
}

function buildNormalizedBoundedField(
  first: string | undefined,
  items: readonly (string | undefined)[],
  last: string | undefined,
  maxChars: number,
  trackItems = false,
): { text: string; keptItems: string[]; itemSig: string } {
  let text = '';
  const keptItems: string[] = [];
  let itemSig = '';

  // Read the optional name and description around the items without copying a large array.
  for (let i = -1; i <= items.length && text.length < maxChars; i++) {
    const part = i === -1 ? first : i === items.length ? last : items[i];
    if (typeof part !== 'string' || !part) {
      continue;
    }
    const offset = text.length + (text ? 1 : 0);
    const remaining = maxChars - offset;
    if (remaining <= 0) {
      break;
    }
    const normalized = normalizeNfkcFast(sliceSafeUtf16(part, remaining));
    const chunk = sliceSafeUtf16(normalized, remaining);
    if (chunk) {
      text += (text ? ' ' : '') + chunk;
    }
    if (part.length > remaining || normalized.length > remaining) {
      break;
    }
    if (trackItems && i >= 0 && i < items.length) {
      // Only intact tags can supply phrases. Equal text can have different tag boundaries.
      keptItems.push(normalized);
      itemSig += `${offset}:${normalized.length},`;
    }
  }
  return { text, keptItems, itemSig };
}

function buildTermFrequencies(tokens: readonly string[]): Map<string, number> {
  const freqs = new Map<string, number>();
  for (const rawToken of tokens) {
    const existing = freqs.get(rawToken);
    if (existing !== undefined) {
      freqs.set(rawToken, existing + 1);
    } else {
      // Detach long slices (>= 13 chars can be V8 SlicedStrings) so cached maps do not retain source buffers.
      const token = rawToken.length >= 13 ? detachSlicedString(rawToken) : rawToken;
      freqs.set(token, 1);
    }
  }
  return freqs;
}

function isAllGenericCompoundIdentifier(term: string): boolean {
  if (!/[\s_-]/.test(term)) {
    return GENERIC_TERMS.has(term) || BM25_STOP_TERMS.has(term);
  }
  const parts = term.split(/[\s_-]+/).filter(Boolean);
  if (parts.length === 0) {
    return true;
  }
  return parts.every(
    (part) =>
      GENERIC_TERMS.has(part) ||
      BM25_STOP_TERMS.has(part) ||
      PURE_DIGITS_RE.test(part) ||
      part.length < 2,
  );
}

function hasSubstantivePhraseToken(normText: string): boolean {
  const tokens = tokenizeText(normText, {
    enableBigrams: false,
    alreadyNormalized: true,
  });
  return tokens.some(
    (token) =>
      !BM25_STOP_TERMS.has(token) &&
      !GENERIC_TERMS.has(token) &&
      !PURE_DIGITS_RE.test(token) &&
      !isAllGenericCompoundIdentifier(token),
  );
}

function asStringArray(value: readonly string[] | undefined | null): readonly string[] {
  return Array.isArray(value) ? value : [];
}

const SIMPLE_ASCII_IDENTIFIER_RE = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

function createCorpusPhraseCollector(normalizedQueryLower: string): {
  readonly activePhrases: string[];
  visitTags: (tags: readonly string[] | undefined | null) => number;
} {
  const rawSeen = new Set<string>();
  const seen = new Set<string>();
  const activePhrases: string[] = [];

  const visitTags = (tags: readonly string[] | undefined | null): number => {
    if (!Array.isArray(tags) || tags.length === 0) {
      return 0;
    }
    let newlyScanned = 0;
    for (const tag of tags) {
      if (typeof tag !== 'string' || tag.length === 0 || rawSeen.has(tag)) {
        continue;
      }
      rawSeen.add(tag);
      // Fast-skip plain lowercase ASCII identifiers without running NFKC normalization.
      if (SIMPLE_ASCII_IDENTIFIER_RE.test(tag)) {
        continue;
      }
      const norm = normalizeComparable(tag);
      // Plain ASCII identifiers (e.g. "sku-42", "tag_1") are already preserved verbatim by the tokenizer;
      // only check non-ASCII/special/spaced phrases and retain only those present in the query.
      if (
        !norm ||
        seen.has(norm) ||
        !LETTER_OR_NUMBER_RE.test(norm) ||
        SIMPLE_ASCII_IDENTIFIER_RE.test(norm)
      ) {
        continue;
      }
      seen.add(norm);
      newlyScanned++;
      // Reject stop-word-only and punctuation-joined generic phrases (e.g. "how to", "get/list", "get.list")
      // so they cannot bypass BM25_STOP_TERMS.
      if (
        containsPhraseWithAsciiBoundary(normalizedQueryLower, norm) &&
        hasSubstantivePhraseToken(norm)
      ) {
        activePhrases.push(norm);
      }
    }
    return newlyScanned;
  };

  return { activePhrases, visitTags };
}

interface FieldTokenData {
  readonly len: number;
  readonly tf: ReadonlyMap<string, number>;
}

interface CachedBaseDocTokens {
  readonly nameAndToolTagsLower: string;
  readonly parametersLower: string;
  readonly serverAndInheritedTagsLower: string;
  readonly descriptionLower: string;
  readonly boundedToolTags: readonly string[];
  readonly boundedServerTags: readonly string[];
  readonly totalTextLength: number;
  readonly totalTokenCount: number;
  readonly baseFields: {
    readonly nameAndToolTags: FieldTokenData;
    readonly description: FieldTokenData;
    readonly serverAndInheritedTags: FieldTokenData;
    readonly parameters: FieldTokenData;
  };
}

interface LexicalTokenCacheEntry {
  readonly cacheKey: string;
  readonly value: CachedBaseDocTokens;
  readonly estimatedBytes: number;
}

const lexicalTokenCache = new Map<string, LexicalTokenCacheEntry>();
let lexicalTokenCacheBytes = 0;
let lexicalTokenCacheHits = 0;
let lexicalTokenCacheMisses = 0;

function estimateStringBytes(text: string): number {
  return text.length === 0 ? 0 : 32 + text.length * 2;
}

function estimateFieldTokenDataBytes(field: FieldTokenData | undefined): number {
  if (!field) {
    return 0;
  }
  let bytes = 64;
  for (const token of field.tf.keys()) {
    bytes += 48 + estimateStringBytes(token);
  }
  return bytes;
}

function estimateCachedEntryBytes(key: string, value: CachedBaseDocTokens): number {
  let bytes = 192 + estimateStringBytes(key);
  bytes += estimateStringBytes(value.nameAndToolTagsLower);
  bytes += estimateStringBytes(value.parametersLower);
  bytes += estimateStringBytes(value.serverAndInheritedTagsLower);
  bytes += estimateStringBytes(value.descriptionLower);
  bytes += 64 + value.boundedToolTags.length * 8;
  for (const tag of value.boundedToolTags) {
    bytes += estimateStringBytes(tag);
  }
  bytes += 64 + value.boundedServerTags.length * 8;
  for (const tag of value.boundedServerTags) {
    bytes += estimateStringBytes(tag);
  }
  bytes += estimateFieldTokenDataBytes(value.baseFields.nameAndToolTags);
  bytes += estimateFieldTokenDataBytes(value.baseFields.description);
  bytes += estimateFieldTokenDataBytes(value.baseFields.serverAndInheritedTags);
  bytes += estimateFieldTokenDataBytes(value.baseFields.parameters);
  return bytes;
}

export function clearLexicalTokenCache(): void {
  lexicalTokenCache.clear();
  lexicalTokenCacheBytes = 0;
  lexicalTokenCacheHits = 0;
  lexicalTokenCacheMisses = 0;
}

export function getLexicalTokenCacheStats(): {
  size: number;
  maxEntries: number;
  estimatedBytes: number;
  maxBytes: number;
  hits: number;
  misses: number;
} {
  return {
    size: lexicalTokenCache.size,
    maxEntries: MAX_TOKEN_CACHE_ENTRIES,
    estimatedBytes: lexicalTokenCacheBytes,
    maxBytes: MAX_TOKEN_CACHE_BYTES,
    hits: lexicalTokenCacheHits,
    misses: lexicalTokenCacheMisses,
  };
}

function getCachedBaseDocTokens(key: string): CachedBaseDocTokens | undefined {
  const existing = lexicalTokenCache.get(key);
  if (existing === undefined) {
    lexicalTokenCacheMisses++;
    return undefined;
  }
  // Refresh LRU recency in O(1) using the stored detached key so lookup slices never re-pin parent strings.
  lexicalTokenCache.delete(existing.cacheKey);
  lexicalTokenCache.set(existing.cacheKey, existing);
  lexicalTokenCacheHits++;
  return existing.value;
}

function setCachedBaseDocTokens(key: string, value: CachedBaseDocTokens): void {
  const entryBytes = estimateCachedEntryBytes(key, value);
  if (entryBytes > MAX_TOKEN_CACHE_BYTES) {
    return;
  }
  // Flatten/detach key only when caching so skipped oversized entries avoid Buffer copies.
  const detachedKey = detachSlicedString(key);

  const existing = lexicalTokenCache.get(detachedKey);
  if (existing !== undefined) {
    lexicalTokenCache.delete(detachedKey);
    lexicalTokenCacheBytes = Math.max(0, lexicalTokenCacheBytes - existing.estimatedBytes);
  }

  while (
    lexicalTokenCache.size > 0 &&
    (lexicalTokenCache.size >= MAX_TOKEN_CACHE_ENTRIES ||
      lexicalTokenCacheBytes + entryBytes > MAX_TOKEN_CACHE_BYTES)
  ) {
    const oldest = lexicalTokenCache.entries().next().value;
    if (oldest === undefined) {
      break;
    }
    const [oldestKey, oldestEntry] = oldest;
    lexicalTokenCache.delete(oldestKey);
    lexicalTokenCacheBytes = Math.max(0, lexicalTokenCacheBytes - oldestEntry.estimatedBytes);
  }

  lexicalTokenCache.set(detachedKey, { cacheKey: detachedKey, value, estimatedBytes: entryBytes });
  lexicalTokenCacheBytes += entryBytes;
}

function buildTokenCacheKey(
  maxDocTextLength: number,
  maxTokensPerDoc: number,
  nameAndToolTagsText: string,
  nameTagSig: string,
  parametersText: string,
  serverAndInheritedTagsText: string,
  serverTagSig: string,
  descriptionText: string,
): string {
  // Length-prefixed visible text projection + in-budget tag boundary signatures only:
  // never includes doc.id, userId, query, or DF stats.
  return (
    `${maxDocTextLength}:${maxTokensPerDoc}\0` +
    `${nameAndToolTagsText.length}:${nameTagSig}\0${nameAndToolTagsText}\0` +
    `${parametersText.length}\0${parametersText}\0` +
    `${serverAndInheritedTagsText.length}:${serverTagSig}\0${serverAndInheritedTagsText}\0` +
    `${descriptionText.length}\0${descriptionText}`
  );
}

function applyActivePhrasesToField(
  base: FieldTokenData,
  lowerText: string,
  activePhrases: readonly string[],
  remainingTokens: number,
): { field: FieldTokenData; addedTerms: string[] } {
  if (remainingTokens <= 0 || lowerText.length === 0 || activePhrases.length === 0) {
    return { field: base, addedTerms: [] };
  }
  const addedTerms: string[] = [];
  for (const phrase of activePhrases) {
    if (addedTerms.length >= remainingTokens) {
      break;
    }
    if (BM25_STOP_TERMS.has(phrase) || base.tf.has(phrase)) {
      continue;
    }
    if (containsPhraseWithAsciiBoundary(lowerText, phrase)) {
      addedTerms.push(phrase);
    }
  }
  if (addedTerms.length === 0) {
    return { field: base, addedTerms };
  }
  const clonedTf = new Map(base.tf);
  for (const phrase of addedTerms) {
    clonedTf.set(phrase, 1);
  }
  return {
    field: { len: base.len + addedTerms.length, tf: clonedTf },
    addedTerms,
  };
}

function buildBaseDocTokens(
  tokenBudget: number,
  nameAndToolTagsText: string,
  parametersText: string,
  serverAndInheritedTagsText: string,
  descriptionText: string,
  boundedToolTags: readonly string[],
  boundedServerTags: readonly string[],
): CachedBaseDocTokens {
  const tokenOptsBase = { alreadyNormalized: true };

  const nameAndToolTagsLower = nameAndToolTagsText.toLowerCase();
  const parametersLower = parametersText.toLowerCase();
  const serverAndInheritedTagsLower = serverAndInheritedTagsText.toLowerCase();
  const descriptionLower = descriptionText.toLowerCase();
  const totalTextLength =
    nameAndToolTagsText.length +
    parametersText.length +
    serverAndInheritedTagsText.length +
    descriptionText.length;

  let remainingTokens = tokenBudget;
  const nameTokens = tokenizeText(nameAndToolTagsText, {
    ...tokenOptsBase,
    maxTokens: remainingTokens,
  });
  remainingTokens = Math.max(0, remainingTokens - nameTokens.length);

  const paramTokens = tokenizeText(parametersText, {
    ...tokenOptsBase,
    maxTokens: remainingTokens,
  });
  remainingTokens = Math.max(0, remainingTokens - paramTokens.length);

  const serverTokens = tokenizeText(serverAndInheritedTagsText, {
    ...tokenOptsBase,
    maxTokens: remainingTokens,
  });
  remainingTokens = Math.max(0, remainingTokens - serverTokens.length);

  const descTokens = tokenizeText(descriptionText, {
    ...tokenOptsBase,
    maxTokens: remainingTokens,
  });

  const nameTf = buildTermFrequencies(nameTokens);
  const descTf = buildTermFrequencies(descTokens);
  const serverTf = buildTermFrequencies(serverTokens);
  const paramTf = buildTermFrequencies(paramTokens);

  return {
    nameAndToolTagsLower,
    parametersLower,
    serverAndInheritedTagsLower,
    descriptionLower,
    boundedToolTags,
    boundedServerTags,
    totalTextLength,
    totalTokenCount:
      nameTokens.length + paramTokens.length + serverTokens.length + descTokens.length,
    baseFields: {
      nameAndToolTags: {
        len: nameTokens.length,
        tf: nameTf,
      },
      description: {
        len: descTokens.length,
        tf: descTf,
      },
      serverAndInheritedTags: {
        len: serverTokens.length,
        tf: serverTf,
      },
      parameters: {
        len: paramTokens.length,
        tf: paramTf,
      },
    },
  };
}

interface PreparedDoc {
  doc: HybridLexicalDocument;
  normVisibleName: string;
  fields: CachedBaseDocTokens['baseFields'];
}

function compareStringsAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function scoreLexicalDocuments(
  query: string,
  documents: readonly HybridLexicalDocument[],
  options?: LexicalScoringOptions,
): LexicalSearchResult {
  const k1 = DEFAULT_K1;
  const b = DEFAULT_B;
  const maxQueryLength = options?.maxQueryLength ?? DEFAULT_MAX_QUERY_LENGTH;
  const rawMaxDocTextLength = options?.maxDocTextLength ?? DEFAULT_MAX_DOC_TEXT_LENGTH;
  const maxDocTextLength =
    Number.isFinite(rawMaxDocTextLength) && rawMaxDocTextLength >= 0
      ? Math.floor(rawMaxDocTextLength)
      : DEFAULT_MAX_DOC_TEXT_LENGTH;
  const rawMaxTokensPerDoc = options?.maxTokensPerDoc ?? DEFAULT_MAX_TOKENS_PER_DOC;
  const maxTokensPerDoc =
    Number.isFinite(rawMaxTokensPerDoc) && rawMaxTokensPerDoc >= 0
      ? Math.floor(rawMaxTokensPerDoc)
      : DEFAULT_MAX_TOKENS_PER_DOC;
  const maxTotalWorkUnits = options?.maxTotalWorkUnits ?? DEFAULT_MAX_TOTAL_WORK_UNITS;

  if (typeof query !== 'string' || query.length === 0) {
    return { hits: [], skipped: true, skipReason: 'empty_query' };
  }
  if (query.length > maxQueryLength) {
    return { hits: [], skipped: true, skipReason: 'budget_exceeded' };
  }

  const normalizedQuery = normalizeNfkcFast(query);
  if (normalizedQuery.length > maxQueryLength) {
    return { hits: [], skipped: true, skipReason: 'budget_exceeded' };
  }
  if (normalizedQuery.trim().length === 0) {
    return { hits: [], skipped: true, skipReason: 'empty_query' };
  }

  if (!documents || documents.length === 0) {
    return { hits: [], skipped: true, skipReason: 'empty_corpus' };
  }

  // Deduplicate documents by internal id, keeping the first occurrence.
  const uniqueDocs: HybridLexicalDocument[] = [];
  const seenDocIds = new Set<string>();
  for (const doc of documents) {
    if (!doc || typeof doc.id !== 'string' || seenDocIds.has(doc.id)) {
      continue;
    }
    seenDocIds.add(doc.id);
    uniqueDocs.push(doc);
  }
  if (uniqueDocs.length === 0) {
    return { hits: [], skipped: true, skipReason: 'empty_corpus' };
  }

  const baseQueryTerms = tokenizeQuery(normalizedQuery);
  if (baseQueryTerms.length === 0) {
    return { hits: [], skipped: true, skipReason: 'no_valid_terms' };
  }
  if (baseQueryTerms.length > DEFAULT_MAX_QUERY_TOKENS) {
    return { hits: [], skipped: true, skipReason: 'budget_exceeded' };
  }

  const normalizedQueryLower = normalizedQuery.toLowerCase();
  const phraseCollector = createCorpusPhraseCollector(normalizedQueryLower);
  let workUnits = normalizedQuery.length;
  if (workUnits > maxTotalWorkUnits) {
    return { hits: [], skipped: true, skipReason: 'budget_exceeded' };
  }

  // Step A: Bound each document to maxDocTextLength in strict field priority, resolve/build cached
  // base tokens, and collect query-matching corpus phrases ONLY from tags that fit within final NFKC budget.
  const cachedDocs: CachedBaseDocTokens[] = new Array(uniqueDocs.length);

  for (let docIdx = 0; docIdx < uniqueDocs.length; docIdx++) {
    const doc = uniqueDocs[docIdx];
    const toolTags = asStringArray(doc.toolTags);
    const serverTags = asStringArray(doc.serverTags);
    const parameterNames = asStringArray(doc.parameterNames);

    // Build a single NFKC-normalized bounded projection in strict field priority for both
    // cache lookup and tokenization; detach strings via Buffer copies only on a cacheable miss.
    let remainingChars = maxDocTextLength;
    const nameProj = buildNormalizedBoundedField(
      doc.visibleToolName,
      toolTags,
      undefined,
      remainingChars,
      true,
    );
    remainingChars = Math.max(0, remainingChars - nameProj.text.length);

    const paramsProj = buildNormalizedBoundedField(
      undefined,
      parameterNames,
      undefined,
      remainingChars,
      false,
    );
    remainingChars = Math.max(0, remainingChars - paramsProj.text.length);

    const serverProj = buildNormalizedBoundedField(
      doc.exposedServerName,
      serverTags,
      doc.serverDescription,
      remainingChars,
      true,
    );
    remainingChars = Math.max(0, remainingChars - serverProj.text.length);

    const rawDescriptionText = typeof doc.description === 'string' ? doc.description : '';
    const descriptionText = normalizeAndTruncateField(rawDescriptionText, remainingChars);

    const cacheKey = buildTokenCacheKey(
      maxDocTextLength,
      maxTokensPerDoc,
      nameProj.text,
      nameProj.itemSig,
      paramsProj.text,
      serverProj.text,
      serverProj.itemSig,
      descriptionText,
    );

    let cached = getCachedBaseDocTokens(cacheKey);
    if (!cached) {
      const canCacheByKey = estimateStringBytes(cacheKey) <= MAX_TOKEN_CACHE_BYTES;
      const detachIfCaching = (text: string): string =>
        canCacheByKey ? detachSlicedString(text) : text;
      // Detach slices only on cacheable misses so warm cache hits avoid copying fields.
      cached = buildBaseDocTokens(
        maxTokensPerDoc,
        detachIfCaching(nameProj.text),
        detachIfCaching(paramsProj.text),
        detachIfCaching(serverProj.text),
        detachIfCaching(descriptionText),
        canCacheByKey ? nameProj.keptItems.map(detachSlicedString) : nameProj.keptItems,
        canCacheByKey ? serverProj.keptItems.map(detachSlicedString) : serverProj.keptItems,
      );
      if (canCacheByKey) {
        setCachedBaseDocTokens(cacheKey, cached);
      }
    }

    const newlyScannedTags =
      phraseCollector.visitTags(cached.boundedToolTags) +
      phraseCollector.visitTags(cached.boundedServerTags);

    workUnits += cached.totalTextLength + cached.totalTokenCount + newlyScannedTags;
    if (workUnits > maxTotalWorkUnits) {
      return { hits: [], skipped: true, skipReason: 'budget_exceeded' };
    }

    cachedDocs[docIdx] = cached;
  }

  const preservePhrases = phraseCollector.activePhrases;
  const queryTerms = baseQueryTerms;
  if (preservePhrases.length > 0) {
    const queryTermSeen = new Set(queryTerms);
    for (const phrase of preservePhrases) {
      if (!queryTermSeen.has(phrase)) {
        queryTermSeen.add(phrase);
        queryTerms.push(phrase);
      }
    }
    if (queryTerms.length > DEFAULT_MAX_QUERY_TOKENS) {
      return { hits: [], skipped: true, skipReason: 'budget_exceeded' };
    }
    workUnits += uniqueDocs.length * preservePhrases.length;
    if (workUnits > maxTotalWorkUnits) {
      return { hits: [], skipped: true, skipReason: 'budget_exceeded' };
    }
  }

  // Step B: Apply corpus-wide active phrases to each prepared document and build final scoring entries.
  const visibleNameCounts = new Map<string, number>();
  const preparedDocs: PreparedDoc[] = new Array(uniqueDocs.length);
  const hasActivePhrases = preservePhrases.length > 0;

  for (let docIdx = 0; docIdx < uniqueDocs.length; docIdx++) {
    const doc = uniqueDocs[docIdx];
    const cached = cachedDocs[docIdx];

    let fields = cached.baseFields;
    if (hasActivePhrases) {
      let remainingTokens = Math.max(0, maxTokensPerDoc - cached.totalTokenCount);
      const nameApplied = applyActivePhrasesToField(
        cached.baseFields.nameAndToolTags,
        cached.nameAndToolTagsLower,
        preservePhrases,
        remainingTokens,
      );
      remainingTokens = Math.max(0, remainingTokens - nameApplied.addedTerms.length);

      const paramApplied = applyActivePhrasesToField(
        cached.baseFields.parameters,
        cached.parametersLower,
        preservePhrases,
        remainingTokens,
      );
      remainingTokens = Math.max(0, remainingTokens - paramApplied.addedTerms.length);

      const serverApplied = applyActivePhrasesToField(
        cached.baseFields.serverAndInheritedTags,
        cached.serverAndInheritedTagsLower,
        preservePhrases,
        remainingTokens,
      );
      remainingTokens = Math.max(0, remainingTokens - serverApplied.addedTerms.length);

      const descApplied = applyActivePhrasesToField(
        cached.baseFields.description,
        cached.descriptionLower,
        preservePhrases,
        remainingTokens,
      );

      if (
        nameApplied.addedTerms.length > 0 ||
        paramApplied.addedTerms.length > 0 ||
        serverApplied.addedTerms.length > 0 ||
        descApplied.addedTerms.length > 0
      ) {
        fields = {
          nameAndToolTags: nameApplied.field,
          description: descApplied.field,
          serverAndInheritedTags: serverApplied.field,
          parameters: paramApplied.field,
        };
      }
    }

    const normVisibleName = normalizeComparable(doc.visibleToolName ?? '');
    if (normVisibleName) {
      visibleNameCounts.set(normVisibleName, (visibleNameCounts.get(normVisibleName) ?? 0) + 1);
    }

    preparedDocs[docIdx] = { doc, normVisibleName, fields };
  }

  const docCount = preparedDocs.length;
  const queryCount = queryTerms.length;
  const scores = new Float64Array(docCount);

  const scoreField = (
    weight: number,
    getField: (entry: PreparedDoc) => FieldTokenData | undefined,
  ): boolean => {
    if (!Number.isFinite(weight) || weight <= 0) {
      return true;
    }

    // Skip documents with empty field content so they do not dilute N or avgLen.
    const activeIndices: number[] = [];
    let totalLen = 0;
    for (let idx = 0; idx < docCount; idx++) {
      const field = getField(preparedDocs[idx]);
      if (field && field.len > 0) {
        activeIndices.push(idx);
        totalLen += field.len;
      }
    }

    const n = activeIndices.length;
    if (n === 0 || totalLen === 0) {
      return true;
    }
    const avgLen = totalLen / n;

    const dfs = new Int32Array(queryCount);
    for (let a = 0; a < n; a++) {
      workUnits += queryCount;
      if (workUnits > maxTotalWorkUnits) {
        return false;
      }
      const field = getField(preparedDocs[activeIndices[a]])!;
      for (let q = 0; q < queryCount; q++) {
        if ((field.tf.get(queryTerms[q]) ?? 0) > 0) {
          dfs[q]++;
        }
      }
    }

    const activeTermIndices: number[] = [];
    const idfs = new Float64Array(queryCount);
    for (let q = 0; q < queryCount; q++) {
      const df = dfs[q];
      if (df > 0) {
        activeTermIndices.push(q);
        idfs[q] = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      }
    }

    if (activeTermIndices.length === 0) {
      return true;
    }

    const activeTermCount = activeTermIndices.length;
    const k1Plus1 = k1 + 1;
    const oneMinusB = 1 - b;
    const bOverAvgLen = b / avgLen;

    for (let a = 0; a < n; a++) {
      const idx = activeIndices[a];
      const field = getField(preparedDocs[idx])!;
      const normFactor = k1 * (oneMinusB + bOverAvgLen * field.len);
      let fieldScore = 0;

      for (let t = 0; t < activeTermCount; t++) {
        const q = activeTermIndices[t];
        const term = queryTerms[q];
        const tf = field.tf.get(term) ?? 0;
        if (tf <= 0) {
          continue;
        }
        const denom = tf + normFactor;
        const termScore = denom > 0 ? (idfs[q] * tf * k1Plus1) / denom : 0;
        if (Number.isFinite(termScore) && termScore > 0) {
          fieldScore += termScore;
        }
      }

      const weighted = fieldScore * weight;
      if (Number.isFinite(weighted) && weighted > 0) {
        scores[idx] += weighted;
      }
    }

    return true;
  };

  const weights = DEFAULT_FIELD_WEIGHTS;
  if (
    !scoreField(weights.nameAndToolTags, (entry) => entry.fields.nameAndToolTags) ||
    !scoreField(weights.description, (entry) => entry.fields.description) ||
    !scoreField(weights.serverAndInheritedTags, (entry) => entry.fields.serverAndInheritedTags) ||
    !scoreField(weights.parameters, (entry) => entry.fields.parameters)
  ) {
    return { hits: [], skipped: true, skipReason: 'budget_exceeded' };
  }

  const normQuery = normalizeComparable(normalizedQuery);
  const hasFullVisibleNameMatch = visibleNameCounts.has(normQuery);
  const hits: LexicalSearchHit[] = [];

  for (let idx = 0; idx < docCount; idx++) {
    const lexicalScore = scores[idx];
    if (!Number.isFinite(lexicalScore) || lexicalScore <= 0) {
      continue;
    }

    const entry = preparedDocs[idx];
    const visibleNameCount = entry.normVisibleName
      ? (visibleNameCounts.get(entry.normVisibleName) ?? 0)
      : 0;
    const isUniqueVisibleName = visibleNameCount === 1;
    const exactVisibleNameMatch =
      isUniqueVisibleName &&
      (normQuery === entry.normVisibleName ||
        (!hasFullVisibleNameMatch &&
          !GENERIC_TERMS.has(entry.normVisibleName) &&
          containsIdentifierBounded(normQuery, entry.normVisibleName)));

    hits.push({
      id: entry.doc.id,
      lexicalScore,
      exactVisibleNameMatch,
    });
  }

  hits.sort((a, b) => {
    if (b.lexicalScore !== a.lexicalScore) {
      return b.lexicalScore - a.lexicalScore;
    }
    return compareStringsAsc(a.id, b.id);
  });

  return {
    hits,
    skipped: false,
  };
}

// The vector window is already unique and ordered. Resolve BM25 ties in that same order.
export function fuseHybridCandidates({
  vectorIds,
  lexicalHits,
}: {
  vectorIds: readonly string[];
  lexicalHits: readonly LexicalSearchHit[];
}) {
  const vectorRanks = new Map(vectorIds.map((id, i) => [id, i + 1]));
  const overlap = lexicalHits
    .filter((hit) => vectorRanks.has(hit.id))
    .sort(
      (a, b) => b.lexicalScore - a.lexicalScore || vectorRanks.get(a.id)! - vectorRanks.get(b.id)!,
    );
  const lexicalRanks = new Map(overlap.map((hit, i) => [hit.id, i + 1]));
  const exact = new Set(overlap.filter((hit) => hit.exactVisibleNameMatch).map((hit) => hit.id));
  const fused = vectorIds.map((id, i) => {
    const lexicalRank = lexicalRanks.get(id);
    const rrfScore =
      1 / (DEFAULT_RRF_K + i + 1) + (lexicalRank ? 1 / (DEFAULT_RRF_K + lexicalRank) : 0);
    return { id, rrfScore };
  });
  // Stable sort retains vector order for equal fusion scores.
  return fused.sort(
    (a, b) => Number(exact.has(b.id)) - Number(exact.has(a.id)) || b.rrfScore - a.rrfScore,
  );
}
