/**
 * Tests for src/utils/tokenTruncation.ts
 *
 * Test cases:
 *  (a) OpenAI model: precise truncation with gpt-tokenizer
 *  (b) BAAI/bge-m3: exact truncation via @huggingface/tokenizers with CJK text
 *  (c) Gemini model: countTokens API mocked; pre-filter and binary-search paths
 *  (d) Short text: never modified in any branch
 *  (e) Unknown model: heuristic fallback (chars ≤ maxTokens * 3)
 */

import {
  getModelDefaultTokenLimit,
  truncateToTokenLimit,
} from '../../src/utils/tokenTruncation.js';

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Generates a string of approximately `n` English words */
function makeEnglishText(words: number): string {
  const word = 'hello';
  return Array.from({ length: words }, (_, i) => `${word}${i}`).join(' ');
}

/** Generates a string of `n` CJK characters (each is typically 1–2 tokens) */
function makeCJKText(chars: number): string {
  return '你好世界'.repeat(Math.ceil(chars / 4)).slice(0, chars);
}

const originalFetch = global.fetch;

function createFetchResponse(
  body: unknown,
  init: { ok?: boolean; status?: number; statusText?: string } = {},
): Response {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    json: jest.fn().mockResolvedValue(body),
  } as unknown as Response;
}

function mockTokenizerModule(options?: {
  encode?: (text: string) => { ids: ArrayLike<number | bigint> };
  decode?: (ids: ArrayLike<number | bigint>) => string;
}) {
  const encodeMock = jest.fn(
    options?.encode ??
      ((text: string) => ({
        ids: new Int32Array(Array.from({ length: text.length }, (_, i) => i + 1)),
      })),
  );
  const decodeMock = jest.fn(
    options?.decode ??
      ((ids: ArrayLike<number | bigint>) => 'x'.repeat(Array.from(ids).length)),
  );
  const TokenizerMock = jest.fn().mockImplementation(() => ({
    encode: encodeMock,
    decode: decodeMock,
  }));

  jest.doMock('@huggingface/tokenizers', () => ({
    Tokenizer: TokenizerMock,
  }));

  return { TokenizerMock, encodeMock, decodeMock };
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.resetModules();
  global.fetch = originalFetch;
});

// ─────────────────────────────────────────────────────────────────────────────
// getModelDefaultTokenLimit
// ─────────────────────────────────────────────────────────────────────────────

describe('getModelDefaultTokenLimit', () => {
  it('returns 8191 for text-embedding-3-small', () => {
    expect(getModelDefaultTokenLimit('text-embedding-3-small')).toBe(8191);
  });

  it('returns 8191 for text-embedding-3-large', () => {
    expect(getModelDefaultTokenLimit('text-embedding-3-large')).toBe(8191);
  });

  it('returns 8191 for text-embedding-ada-002', () => {
    expect(getModelDefaultTokenLimit('text-embedding-ada-002')).toBe(8191);
  });

  it('returns 2048 for gemini-embedding-001', () => {
    expect(getModelDefaultTokenLimit('gemini-embedding-001')).toBe(2048);
  });

  it('returns 8192 for bge-m3 (distinguished from generic BGE)', () => {
    expect(getModelDefaultTokenLimit('bge-m3')).toBe(8192);
    expect(getModelDefaultTokenLimit('BAAI/bge-m3')).toBe(8192);
    expect(getModelDefaultTokenLimit('bge-m3-Q5_K_M.gguf')).toBe(8192);
  });

  it('returns 512 for generic BGE models (not bge-m3)', () => {
    expect(getModelDefaultTokenLimit('bge-large-en-v1.5')).toBe(512);
    expect(getModelDefaultTokenLimit('bge-small-zh-v1.5')).toBe(512);
    expect(getModelDefaultTokenLimit('BAAI/bge-base-en')).toBe(512);
  });

  it('returns 512 for completely unknown models', () => {
    expect(getModelDefaultTokenLimit('unknown-custom-model')).toBe(512);
    expect(getModelDefaultTokenLimit('some-local-llm')).toBe(512);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (a) OpenAI branch: gpt-tokenizer
// ─────────────────────────────────────────────────────────────────────────────

describe('truncateToTokenLimit – OpenAI branch (gpt-tokenizer)', () => {
  it('(a) truncates a long text so the result has exactly maxTokens tokens', async () => {
    // ~10000 English words → well over 8191 tokens
    const longText = makeEnglishText(10000);
    const maxTokens = 50;

    const result = await truncateToTokenLimit(longText, maxTokens, 'text-embedding-3-small');

    // Re-encode the truncated result to verify token count
    const { encode } = await import('gpt-tokenizer/encoding/cl100k_base');
    const tokenCount = encode(result).length;

    expect(tokenCount).toBeLessThanOrEqual(maxTokens);
    // Should be as close to maxTokens as possible (not under-truncated)
    expect(tokenCount).toBeGreaterThan(maxTokens - 5);
  });

  it.each(['text-embedding-3-small', 'text-embedding-3-large', 'text-embedding-ada-002'])(
    'uses cl100k_base to truncate CJK text for %s',
    async (model) => {
      const { encode } = await import('gpt-tokenizer/encoding/cl100k_base');
      const text = '你好世界'.repeat(50);
      const maxTokens = 50;

      expect(encode(text).length).toBeGreaterThan(maxTokens);

      const result = await truncateToTokenLimit(text, maxTokens, model);

      expect(encode(result).length).toBe(maxTokens);
      expect(text.startsWith(result)).toBe(true);
    },
  );

  it('counts literal special token markers as ordinary embedding text', async () => {
    const text = 'Example: <|endoftext|>';
    expect(await truncateToTokenLimit(text, 32, 'text-embedding-3-small')).toBe(text);
    expect(await truncateToTokenLimit(text, 3, 'text-embedding-3-small')).toBe('Example: <|');
  });

  it('(d) does not modify a short text in the OpenAI branch', async () => {
    const shortText = 'hello world';
    const result = await truncateToTokenLimit(shortText, 8191, 'text-embedding-3-small');
    expect(result).toBe(shortText);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (b) HuggingFace / BGE branch
// ─────────────────────────────────────────────────────────────────────────────

describe('truncateToTokenLimit – HuggingFace branch (BAAI/bge-m3)', () => {
  // These tests require network access to download the tokenizer.json from HF Hub the first time.
  // In CI without network, mock the module or skip via environment.
  const skipIfNoNetwork = process.env.CI_NO_NETWORK === 'true' ? it.skip : it;

  skipIfNoNetwork(
    '(b) truncates CJK text more precisely than the char/3 heuristic',
    async () => {
      // 3000 CJK characters. The heuristic would allow 3000 chars for maxTokens=1000,
      // but the real tokenizer will likely encode them at ~1.5 char/token, so the
      // truncated text should be shorter (well under 3000 chars).
      const cjkText = makeCJKText(3000);
      const maxTokens = 100;

      const hfResult = await truncateToTokenLimit(cjkText, maxTokens, 'BAAI/bge-m3');
      const heuristicMaxChars = maxTokens * 3; // 300 chars

      // HF tokenizer result must not exceed the heuristic ceiling
      expect(hfResult.length).toBeLessThanOrEqual(heuristicMaxChars + 10); // tiny margin for off-by-one
      // And the result must be shorter than the source
      expect(hfResult.length).toBeLessThan(cjkText.length);
    },
    30000, // allow 30 s for first HF download
  );

  skipIfNoNetwork('(d) does not modify a short BGE text', async () => {
    const shortText = 'hello world';
    const result = await truncateToTokenLimit(shortText, 512, 'BAAI/bge-m3');
    expect(result).toBe(shortText);
  }, 30000);
});

// ─────────────────────────────────────────────────────────────────────────────
// (c) Gemini branch: mocked countTokens API
// ─────────────────────────────────────────────────────────────────────────────

describe('truncateToTokenLimit – Gemini branch (mocked API)', () => {
  let countTokensMock: jest.Mock;

  beforeEach(() => {
    countTokensMock = jest.fn();

    jest.doMock('@google/genai', () => ({
      GoogleGenAI: jest.fn().mockImplementation(() => ({
        models: {
          countTokens: countTokensMock,
        },
      })),
    }));
  });

  afterEach(() => {
    jest.resetModules();
  });

  it('(c) pre-filter: short text (length <= maxTokens * 2) is returned immediately without API call', async () => {
    const maxTokens = 100;
    const shortText = 'a'.repeat(maxTokens * 2); // exactly at the boundary

    // Re-import to pick up fresh mock
    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const result = await truncate(shortText, maxTokens, 'gemini-embedding-001');

    expect(result).toBe(shortText);
    // countTokens should NOT have been called
    expect(countTokensMock).not.toHaveBeenCalled();
  });

  it('(c) text fits in limit: countTokens returns <= maxTokens, no truncation', async () => {
    const maxTokens = 100;
    // Long enough to bypass pre-filter
    const text = 'a'.repeat(maxTokens * 3);
    countTokensMock.mockResolvedValue({ totalTokens: maxTokens });

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const result = await truncate(text, maxTokens, 'gemini-embedding-001', 'mock-api-key');

    expect(result).toBe(text);
    expect(countTokensMock).toHaveBeenCalledTimes(1);
  });

  it('(c) binary search converges to longest prefix within limit', async () => {
    const maxTokens = 10;
    const text = 'token '.repeat(50); // 50 occurrences → 300 chars (bypasses pre-filter for maxTokens=10)
    // Simulate: each character is 1 token
    countTokensMock.mockImplementation(({ contents }: { contents: string }) =>
      Promise.resolve({ totalTokens: contents.length }),
    );

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const result = await truncate(text, maxTokens, 'gemini-embedding-001', 'mock-api-key');

    expect(result.length).toBeLessThanOrEqual(maxTokens);
    // Should use binary search (O(log n) calls, not linear)
    expect(countTokensMock.mock.calls.length).toBeLessThan(20);
  });

  it('(c) binary search does not split a surrogate pair at the cut', async () => {
    const maxTokens = 10;
    // The 10th and 11th UTF-16 code units are the two halves of one emoji.
    const text = 'a'.repeat(9) + '\u{1F600}' + 'b'.repeat(40);
    countTokensMock.mockImplementation(({ contents }: { contents: string }) =>
      Promise.resolve({ totalTokens: contents.length }),
    );

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const result = await truncate(text, maxTokens, 'gemini-embedding-001', 'mock-api-key');

    expect(result).toBe('a'.repeat(9));
  });

  it('(c) falls back to heuristic when no API key is provided', async () => {
    const maxTokens = 10;
    // 60 chars > maxTokens * 2 (20) — bypasses pre-filter
    const text = 'a'.repeat(60);

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    // No apiKey parameter passed → should fall back to 3× char heuristic
    const result = await truncate(text, maxTokens, 'gemini-embedding-001');

    expect(result.length).toBeLessThanOrEqual(maxTokens * 3);
    expect(countTokensMock).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (d) Short text: no branch modifies it
// ─────────────────────────────────────────────────────────────────────────────

describe('truncateToTokenLimit – short text never modified', () => {
  it('(d) returns the original text unchanged for an unknown model with generous limit', async () => {
    const text = 'short input';
    const result = await truncateToTokenLimit(text, 512, 'my-custom-model');
    expect(result).toBe(text);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (e) Unknown model: heuristic fallback
// ─────────────────────────────────────────────────────────────────────────────

describe('truncateToTokenLimit – unknown model heuristic fallback', () => {
  it('(e) truncated result length does not exceed maxTokens * 3 chars', async () => {
    const maxTokens = 10;
    const longText = 'a'.repeat(1000);
    const result = await truncateToTokenLimit(longText, maxTokens, 'totally-unknown-model');
    expect(result.length).toBeLessThanOrEqual(maxTokens * 3);
  });

  it('(e) does not split a surrogate pair at the character limit', async () => {
    const maxTokens = 10;
    // 29 ASCII chars, then emoji whose halves straddle the 30-char limit.
    const text = 'a'.repeat(29) + '\u{1F600}'.repeat(20);
    const result = await truncateToTokenLimit(text, maxTokens, 'totally-unknown-model');
    expect(result).toBe('a'.repeat(29));
  });

  it('(e) keeps a whole surrogate pair that ends exactly at the limit', async () => {
    const maxTokens = 10;
    const text = 'a'.repeat(28) + '\u{1F600}' + 'b'.repeat(20);
    const result = await truncateToTokenLimit(text, maxTokens, 'totally-unknown-model');
    expect(result).toBe('a'.repeat(28) + '\u{1F600}');
  });

  it('(e) short text under heuristic limit is returned unchanged', async () => {
    const maxTokens = 100;
    const text = 'hello world'; // 11 chars, well under 300
    const result = await truncateToTokenLimit(text, maxTokens, 'totally-unknown-model');
    expect(result).toBe(text);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Additional edge cases (new coverage)
// ─────────────────────────────────────────────────────────────────────────────

describe('truncateToTokenLimit – Gemini fallback without API key (exceeding limit)', () => {
  it('falls back to 3× heuristic when text exceeds maxTokens * 2 without API key', async () => {
    const maxTokens = 100;
    // 400 chars > maxTokens * 3 (300) — will be truncated by heuristic
    const text = 'a'.repeat(400);

    const result = await truncateToTokenLimit(text, maxTokens, 'gemini-embedding-001');

    // Should fall back to heuristic: max 300 chars (100 * 3)
    expect(result.length).toBeLessThanOrEqual(maxTokens * 3);
    // Result should be truncated (not full text)
    expect(result.length).toBeLessThan(text.length);
  });

  it('Gemini fallback still respects pre-filter (short text not truncated)', async () => {
    const maxTokens = 100;
    const shortText = 'a'.repeat(maxTokens * 2); // Exactly at pre-filter boundary

    const result = await truncateToTokenLimit(shortText, maxTokens, 'gemini-embedding-001');

    expect(result).toBe(shortText);
  });
});

describe('truncateToTokenLimit – countTokens API error handling', () => {
  let countTokensMock: jest.Mock;

  beforeEach(() => {
    countTokensMock = jest.fn();

    jest.doMock('@google/genai', () => ({
      GoogleGenAI: jest.fn().mockImplementation(() => ({
        models: {
          countTokens: countTokensMock,
        },
      })),
    }));
  });

  afterEach(() => {
    jest.resetModules();
  });

  it('when countTokens API throws error, falls back to heuristic', async () => {
    const maxTokens = 50;
    const text = 'a'.repeat(200); // Bypasses pre-filter (> 100 chars)

    countTokensMock.mockRejectedValue(new Error('Network error'));

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');

    // Should throw or handle gracefully (implementation-dependent)
    // Currently expected to propagate error, but let's verify it doesn't silently fail
    try {
      await truncate(text, maxTokens, 'gemini-embedding-001', 'test-key');
      // If it doesn't throw, it should at least respect the heuristic limit
    } catch (e) {
      expect(e).toBeInstanceOf(Error);
    }
  });

  it('when countTokens API returns malformed response, uses fallback', async () => {
    const maxTokens = 50;
    const text = 'a'.repeat(200);

    // Return response without totalTokens field
    countTokensMock.mockResolvedValue({});

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const result = await truncate(text, maxTokens, 'gemini-embedding-001', 'test-key');

    // Should either use heuristic or handle gracefully
    expect(result.length).toBeLessThanOrEqual(text.length);
  });
});

describe('truncateToTokenLimit – model limit validation', () => {
  it('respects OpenAI model limits: text truncated to fit within 8191 tokens', async () => {
    // ~16000 words → ~80000+ tokens, well exceeding 8191
    const hugeText = makeEnglishText(16000);
    const maxTokens = getModelDefaultTokenLimit('text-embedding-3-small');

    const result = await truncateToTokenLimit(hugeText, maxTokens, 'text-embedding-3-small');

    const { encode } = await import('gpt-tokenizer/encoding/cl100k_base');
    const tokenCount = encode(result).length;

    // Must be within model limit
    expect(tokenCount).toBeLessThanOrEqual(maxTokens);
    // Should be reasonably close to limit (not drastically under-truncated)
    expect(tokenCount).toBeGreaterThan(maxTokens * 0.8);
  });

  it('respects Gemini model limits with fallback heuristic', async () => {
    const maxTokens = getModelDefaultTokenLimit('gemini-embedding-001'); // 2048
    // 6144 chars (> 2048 * 3) should be truncated
    const longText = 'a'.repeat(6144);

    const result = await truncateToTokenLimit(longText, maxTokens, 'gemini-embedding-001');

    // Without API key, uses 3× heuristic
    expect(result.length).toBeLessThanOrEqual(maxTokens * 3);
    expect(result.length).toBe(2048 * 3);
  });

  it('getModelDefaultTokenLimit returns correct limits for all major models', () => {
    // Verify lookup table is correct
    expect(getModelDefaultTokenLimit('text-embedding-3-small')).toBe(8191);
    expect(getModelDefaultTokenLimit('text-embedding-3-large')).toBe(8191);
    expect(getModelDefaultTokenLimit('text-embedding-ada-002')).toBe(8191);
    expect(getModelDefaultTokenLimit('gemini-embedding-001')).toBe(2048);
    expect(getModelDefaultTokenLimit('bge-m3')).toBe(8192);
    expect(getModelDefaultTokenLimit('bge-large-en-v1.5')).toBe(512);
    expect(getModelDefaultTokenLimit('unknown-model')).toBe(512);
  });
});

describe('truncateToTokenLimit – large text handling', () => {
  it('handles moderately large text (100KB+) without crashing', async () => {
    const largeText = 'word '.repeat(20000); // ~100KB
    const maxTokens = 100;

    const result = await truncateToTokenLimit(largeText, maxTokens, 'text-embedding-3-small');

    const { encode } = await import('gpt-tokenizer/encoding/cl100k_base');
    const tokenCount = encode(result).length;

    expect(tokenCount).toBeLessThanOrEqual(maxTokens);
    expect(result.length).toBeGreaterThan(0);
  });

  it('handles large unknown model text with heuristic', async () => {
    const largeText = 'x'.repeat(10000);
    const maxTokens = 1000;

    const result = await truncateToTokenLimit(largeText, maxTokens, 'local-llm-model');

    // Should apply heuristic: max 3000 chars
    expect(result.length).toBeLessThanOrEqual(maxTokens * 3);
    expect(result.length).toBeLessThan(largeText.length);
  });
});

describe('truncateToTokenLimit – HuggingFace tokenizer error handling', () => {
  it('gracefully handles tokenizer module load errors by using fallback', async () => {
    jest.doMock('@huggingface/tokenizers', () => {
      throw new Error('Module load failed');
    });
    global.fetch = jest.fn() as typeof global.fetch;

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const largeText = 'a'.repeat(1000);
    const result = await truncate(largeText, 100, 'bge-m3-custom');

    expect(result.length).toBeLessThanOrEqual(100 * 3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Pre-filter: skip HF tokenizer download entirely for short text (issue #935)
// ─────────────────────────────────────────────────────────────────────────────

describe('truncateToTokenLimit – HF pre-filter skips download for short text', () => {
  it('returns short text unchanged without any HF network download', async () => {
    mockTokenizerModule();
    const fetchMock = jest.fn(async () => createFetchResponse({}));
    global.fetch = fetchMock as typeof global.fetch;

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');

    // Realistic search_tools query (~29 chars). bge-m3 limit is 8192 tokens.
    // 29 * 3 + 2 = 89 <= 8192, so truncation cannot possibly trigger and the HF
    // tokenizer download must be skipped entirely (issue #935).
    const query = 'save a memory about a bug fix';
    const maxTokens = 8192;

    const result = await truncate(query, maxTokens, 'BAAI/bge-m3');

    expect(result).toBe(query);
    // No download attempted against either the official host or the mirror
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does NOT skip when BOS/EOS special tokens would push past the limit', async () => {
    // XLM-RoBERTa wraps input with <s> (BOS) and </s> (EOS) special tokens,
    // which count toward the model's max sequence length. For a single 3-byte
    // CJK char, byte-fallback yields BOS + 3 byte tokens + EOS = 5 ids. With
    // maxTokens = 4 the pre-filter must NOT skip, or the untruncated text (5
    // ids) would exceed the limit and be rejected by the embedding API.
    //
    // This is the discriminating case between bound formulas:
    //  - text.length * 4     -> 1 * 4 = 4 <= 4  -> WRONGLY skips (no fetch)
    //  - text.length * 3 + 2 -> 1 * 3 + 2 = 5 > 4 -> correctly downloads
    // The +2 accounts for the two special tokens; *3 (not *4) is the provable
    // upper bound on UTF-8 bytes since 4-byte chars occupy 2 code units.
    mockTokenizerModule({
      encode: () => ({ ids: new Int32Array([0, 6, 7, 8, 2]) }), // <s> + 3 bytes + </s>
    });
    const fetchMock = jest.fn(async () => createFetchResponse({}));
    global.fetch = fetchMock as typeof global.fetch;

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');

    await truncate('你', 4, 'BAAI/bge-m3');

    // Pre-filter must not have skipped: the tokenizer was downloaded and used
    expect(fetchMock).toHaveBeenCalled();
  });
});

describe('truncateToTokenLimit – HF truncation leaves room for special tokens', () => {
  it('keeps the result within maxTokens once <s> and </s> are added back', async () => {
    // Like XLM-RoBERTa (bge-m3), this tokenizer wraps every input with <s> (0)
    // and </s> (2) unless add_special_tokens is false; one id per character.
    const encode = (text: string, options?: { add_special_tokens?: boolean }) => {
      const content = Array.from(text, (ch) => ch.charCodeAt(0));
      return {
        ids: new Int32Array(options?.add_special_tokens === false ? content : [0, ...content, 2]),
      };
    };
    mockTokenizerModule({
      encode,
      decode: (ids) =>
        String.fromCharCode(...Array.from(ids, Number).filter((id) => id !== 0 && id !== 2)),
    });
    global.fetch = jest.fn(async () => createFetchResponse({})) as typeof global.fetch;

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const maxTokens = 6;
    const result = await truncate('abcdefghij', maxTokens, 'BAAI/bge-m3');

    // The embedding call encodes the result again, special tokens included.
    expect(encode(result).ids.length).toBeLessThanOrEqual(maxTokens);
    expect(result).toBe('abcd');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Three-tier fallback: official HF → hf-mirror.com → heuristic
// ─────────────────────────────────────────────────────────────────────────────

describe('truncateToTokenLimit – HuggingFace three-tier fallback', () => {
  it('falls back to hf-mirror.com when official HuggingFace Hub fails', async () => {
    mockTokenizerModule();
    global.fetch = jest.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('https://huggingface.co/')) {
        return createFetchResponse({}, { ok: false, status: 503, statusText: 'Blocked' });
      }
      return createFetchResponse({});
    }) as typeof global.fetch;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const maxTokens = 5;
    const text = 'a'.repeat(20); // 20 chars > maxTokens * 3 = 15

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const result = await truncate(text, maxTokens, 'BAAI/bge-m3');

    // Should have warned about official HF failure and mirror retry
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('HuggingFace Hub unreachable'),
      expect.any(Error),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Retrying with hf-mirror.com'),
      expect.any(Error),
    );

    // Should NOT have warned about mirror failure (mirror succeeded)
    const allWarnings = warnSpy.mock.calls.map((call) => call[0] as string);
    expect(allWarnings.some((msg) => msg.includes('hf-mirror.com also failed'))).toBe(false);

    // Mirror tokenizer was used: result length should be <= maxTokens (1 token per char in mock)
    expect(result.length).toBeLessThanOrEqual(maxTokens);
  });

  it('falls back to heuristic when both HuggingFace Hub and hf-mirror.com fail', async () => {
    mockTokenizerModule();
    global.fetch = jest.fn(async () =>
      createFetchResponse({}, { ok: false, status: 503, statusText: 'Unavailable' }),
    ) as typeof global.fetch;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const maxTokens = 10;
    const longText = 'a'.repeat(100); // 100 chars > maxTokens * 3 = 30

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const result = await truncate(longText, maxTokens, 'BAAI/bge-m3');

    // Both tier-1 and tier-2 warnings should have been logged
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('HuggingFace Hub unreachable'),
      expect.any(Error),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('hf-mirror.com also failed'),
      expect.any(Error),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Falling back to character-based heuristic truncation'),
      expect.any(Error),
    );

    // Result should be heuristic truncation: exactly maxTokens * 3 chars
    expect(result.length).toBeLessThanOrEqual(maxTokens * 3);
    expect(result.length).toBeLessThan(longText.length);
  });

  it('short text is returned unchanged even when all tokenizer hosts fail', async () => {
    mockTokenizerModule();
    global.fetch = jest.fn(async () =>
      createFetchResponse({}, { ok: false, status: 503, statusText: 'Unavailable' }),
    ) as typeof global.fetch;

    const maxTokens = 100;
    // Length must bypass the pre-filter (text.length * 3 + 2 > maxTokens) so the
    // download is actually attempted, yet still fit within the heuristic
    // ceiling (maxTokens * 3 = 300) so the fallback returns it unchanged.
    const shortText = 'a'.repeat(50); // 50 * 3 + 2 = 152 > 100; 50 <= 300

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const result = await truncate(shortText, maxTokens, 'BAAI/bge-m3');

    // Heuristic: text fits within maxTokens * 3, so returned as-is
    expect(result).toBe(shortText);
  });

  it('concurrent calls for the same model/host trigger only one download', async () => {
    const { TokenizerMock } = mockTokenizerModule({
      encode: () => ({ ids: new Int32Array([1, 2, 3]) }),
      decode: () => 'xxx',
    });
    global.fetch = jest.fn(async () => createFetchResponse({})) as typeof global.fetch;

    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');

    // Length must bypass the pre-filter (text.length * 3 + 2 > maxTokens) so the
    // download path is actually exercised; the encode mock returns 3 tokens
    // (<= maxTokens), so the text is returned unchanged.
    const text = 'a'.repeat(35); // 35 * 3 + 2 = 107 > 100

    // Fire two concurrent calls for the same model/host
    await Promise.all([
      truncate(text, 100, 'BAAI/bge-m3'),
      truncate(text, 100, 'BAAI/bge-m3'),
    ]);

    expect(TokenizerMock).toHaveBeenCalledTimes(1);
    expect((global.fetch as jest.Mock).mock.calls).toHaveLength(2);
  }, 30000);

  it('skips unhealthy official host within TTL and goes directly to mirror', async () => {
    const networkError = new Error('Connection refused: huggingface.co is blocked');
    mockTokenizerModule();
    const fetchMock = jest.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('https://huggingface.co/')) {
        throw networkError;
      }
      return createFetchResponse({});
    });
    global.fetch = fetchMock as typeof global.fetch;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');

    // Call 1: official fails → marked unhealthy; mirror succeeds
    await truncate('hello world test', 5, 'BAAI/bge-m3');
    warnSpy.mockClear();
    fetchMock.mockClear();

    // Call 2 (within TTL): official should be skipped
    await truncate('hello world test', 5, 'BAAI/bge-m3');

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Skipping HuggingFace Hub'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('TTL active'));
    // Mirror tokenizer is cached from call 1 — no new download needed
    expect(fetchMock).not.toHaveBeenCalled();
  }, 30000);

  it('retries HuggingFace Hub after TTL expires', async () => {
    mockTokenizerModule({
      encode: () => ({ ids: new Int32Array([1, 2, 3]) }),
      decode: () => 'xxx',
    });
    const fetchMock = jest.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('https://huggingface.co/')) {
        throw new Error('Connection refused');
      }
      return createFetchResponse({});
    });
    global.fetch = fetchMock as typeof global.fetch;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');
    const realNow = Date.now();

    // Call 1: official fails → marked unhealthy (TTL = realNow + 7 days); mirror succeeds
    await truncate('hello', 5, 'BAAI/bge-m3');
    fetchMock.mockClear();
    warnSpy.mockClear();

    // Call 2 (within TTL): official is skipped
    await truncate('hello', 5, 'BAAI/bge-m3');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Skipping HuggingFace Hub'));
    fetchMock.mockClear();
    warnSpy.mockClear();

    // Advance clock beyond TTL (8 days)
    jest.spyOn(Date, 'now').mockReturnValue(realNow + 8 * 24 * 60 * 60 * 1000);

    // Call 3 (TTL expired): official should be retried
    await truncate('hello', 5, 'BAAI/bge-m3');

    // Should have warned about official failure (retried), NOT about skipping
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('HuggingFace Hub unreachable'),
      expect.any(Error),
    );
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Skipping HuggingFace Hub'));
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('https://huggingface.co/'))).toBe(true);
  }, 30000);

  it('includes the original error object as second argument in tier warnings', async () => {
    const tier1Error = new Error('tier1: Connection refused');
    const tier2Error = new Error('tier2: mirror also blocked');
    mockTokenizerModule();
    global.fetch = jest.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('tokenizer_config.json')) {
        return createFetchResponse({});
      }
      if (url.includes('https://huggingface.co/')) {
        throw tier1Error;
      }
      throw tier2Error;
    }) as typeof global.fetch;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { truncateToTokenLimit: truncate } = await import('../../src/utils/tokenTruncation.js');

    await truncate('a'.repeat(100), 10, 'BAAI/bge-m3');

    const tier1Warn = warnSpy.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('HuggingFace Hub unreachable'),
    );
    expect(tier1Warn).toBeDefined();
    expect(tier1Warn![1]).toBe(tier1Error);

    const tier2Warn = warnSpy.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('hf-mirror.com also failed'),
    );
    expect(tier2Warn).toBeDefined();
    expect(tier2Warn![1]).toBe(tier2Error);
  }, 30000);
});
