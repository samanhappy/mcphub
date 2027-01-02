/**
 * Lightweight MCP tool-result compression.
 *
 * Design inspired by Headroom's Apache-2.0 content routing and log/search/diff
 * compression strategies, reimplemented for MCPHub.
 */
import type { ToolResultCompressionConfig, ToolResultCompressionStrategy } from '../types/index.js';
import { countTokens } from '../utils/tokenCost.js';
import { getCachedSystemConfig } from '../utils/systemConfigCache.js';
import { getSystemConfigDao } from '../dao/index.js';
import { logger } from '../utils/logger.js';
import { sliceAtCodePoint, sliceLastAtCodePoint } from '../utils/tokenTruncation.js';

export const DEFAULT_BINARY_PAYLOAD_MAX_TOKENS = 25000;
const MAX_EXCLUDED_SERVERS = 200;

const DEFAULT_CONFIG: Required<ToolResultCompressionConfig> = {
  enabled: false,
  minTokens: 2000,
  maxOutputTokens: 1200,
  strategy: 'auto',
  binaryPayloadMaxTokens: DEFAULT_BINARY_PAYLOAD_MAX_TOKENS,
  excludedServers: [],
};

const VALID_STRATEGIES = new Set<ToolResultCompressionStrategy>([
  'auto',
  'json',
  'log',
  'search',
  'diff',
  'text',
]);

type TextContentBlock = {
  type: string;
  text?: unknown;
  [key: string]: unknown;
};

type ToolResultLike = {
  content?: TextContentBlock[];
  isError?: boolean;
  [key: string]: unknown;
};

type CompressionMetadata = {
  strategy: Exclude<ToolResultCompressionStrategy, 'auto'>;
  omittedEncodedChars?: number;
  omittedItems?: number;
  omittedLines?: number;
  omittedMatches?: number;
  omittedHunks?: number;
};

type TextCompressionResult = {
  text: string;
  metadata: CompressionMetadata;
};

export type ToolResultCompressionContext = {
  serverName?: string;
  toolName?: string;
  group?: string;
  disableResultCompression?: boolean;
};

const normalizePositiveInteger = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const normalized = Math.floor(value);
  return normalized > 0 ? normalized : fallback;
};

export const normalizeExcludedServers = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const name = entry.trim();
    if (name && !names.includes(name)) names.push(name);
    if (names.length >= MAX_EXCLUDED_SERVERS) break;
  }
  return names;
};

export const normalizeToolResultCompressionConfig = (
  config?: ToolResultCompressionConfig,
): Required<ToolResultCompressionConfig> => {
  const strategy = config?.strategy;
  return {
    enabled: config?.enabled === true,
    minTokens: normalizePositiveInteger(config?.minTokens, DEFAULT_CONFIG.minTokens),
    maxOutputTokens: normalizePositiveInteger(
      config?.maxOutputTokens,
      DEFAULT_CONFIG.maxOutputTokens,
    ),
    strategy: strategy && VALID_STRATEGIES.has(strategy) ? strategy : DEFAULT_CONFIG.strategy,
    binaryPayloadMaxTokens: normalizePositiveInteger(
      config?.binaryPayloadMaxTokens,
      DEFAULT_CONFIG.binaryPayloadMaxTokens,
    ),
    excludedServers: normalizeExcludedServers(config?.excludedServers),
  };
};

// A long unbroken run of the base64 (or base64url) alphabet. Prose, logs and
// JSON keys always break such runs with spaces or punctuation; encoded file
// content does not. Hex digests are far shorter than the threshold.
const ENCODED_RUN_MIN_CHARS = 256;
// Runs this long count even without the usual letter/digit mix (e.g. the
// "AAAA..." encoding of zero-filled data).
const ENCODED_UNIFORM_RUN_MIN_CHARS = 1024;
// A block counts as a binary payload when encoded runs make up this share of it.
const ENCODED_DOMINANT_RATIO = 0.5;
const ENCODED_RUN_PATTERNS = [
  new RegExp(`[A-Za-z0-9+/]{${ENCODED_RUN_MIN_CHARS},}={0,2}`, 'g'),
  new RegExp(`[A-Za-z0-9_-]{${ENCODED_RUN_MIN_CHARS},}={0,2}`, 'g'),
];
// MIME-style base64: at least three full lines of one fixed width (60-120
// chars) plus an optional shorter last line, separated by raw or JSON-escaped
// (also nested) line breaks. Only such blocks are joined for detection, so a
// list of hashes, ids or names stays an ordinary list.
const LINE_BREAK = String.raw`(?:(?:\\+r)?\\+n|\r?\n)`;
const MIME_BLOCK = new RegExp(
  `(?:[A-Za-z0-9+/]{60,120}${LINE_BREAK}){3,}[A-Za-z0-9+/]{0,120}={0,2}`,
  'g',
);
const LINE_BREAK_ONLY = new RegExp(LINE_BREAK, 'g');

const joinMimeBlock = (block: string): string | null => {
  const lines = block.split(LINE_BREAK_ONLY);
  const width = lines[0].length;
  const full = lines.slice(0, -1);
  const last = lines[lines.length - 1];
  if (!full.every((line) => line.length === width) || last.length > width) return null;
  const joined = lines.join('');
  // Keep fixed-width hash lists out of the fallback for uniform file data.
  const uniform =
    joined.length >= ENCODED_UNIFORM_RUN_MIN_CHARS && /^([A-Za-z0-9+/])\1*={0,2}$/.test(joined);
  return hasEncodingMix(joined) || uniform ? joined : null;
};

const hasEncodingMix = (run: string): boolean =>
  /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run);

const isEncodedRun = (run: string): boolean =>
  hasEncodingMix(run) ||
  // Uniform data such as the AAAA... of zero bytes; a run of only '-', '_'
  // or '=' is a separator line, not data.
  (run.length >= ENCODED_UNIFORM_RUN_MIN_CHARS && /[A-Za-z0-9+/]/.test(run));

const joinMimeBlocks = (text: string): string =>
  text.replace(MIME_BLOCK, (block) => joinMimeBlock(block) ?? block);

/** Share of `text` (after joining wrapped lines) that is encoded binary data. */
export const encodedPayloadRatio = (text: string): number => {
  if (text.length === 0) return 0;
  const joined = joinMimeBlocks(text);
  // The two alphabets overlap; take the larger total rather than the sum.
  const totals = ENCODED_RUN_PATTERNS.map((pattern) => {
    let total = 0;
    for (const match of joined.matchAll(pattern)) {
      if (isEncodedRun(match[0])) total += match[0].length;
    }
    return total;
  });
  return Math.max(...totals) / joined.length;
};

export const containsEncodedBinaryPayload = (text: string): boolean =>
  encodedPayloadRatio(text) > 0;

/** Replace embedded encoded runs with an explicit placeholder; returns chars removed. */
const omitEmbeddedEncodedRuns = (text: string): { text: string; omitted: number } => {
  let omitted = 0;
  // Wrapped attachments first: each line alone is below the run threshold.
  let output = text.replace(MIME_BLOCK, (block) => {
    const joined = joinMimeBlock(block);
    if (joined === null) return block;
    omitted += joined.length;
    return `[mcphub:omitted ${joined.length} base64 chars]`;
  });
  for (const pattern of ENCODED_RUN_PATTERNS) {
    output = output.replace(pattern, (run) => {
      if (!isEncodedRun(run)) return run;
      omitted += run.length;
      return `[mcphub:omitted ${run.length} base64 chars]`;
    });
  }
  return { text: output, omitted };
};

export const binaryPayloadTooLargeMessage = (tokens: number, limit: number): string =>
  `[mcphub:binary-payload-too-large tokens=${tokens} limit=${limit}]\n` +
  'This tool result contains encoded binary data (base64). MCPHub never shortens encoded ' +
  'data, because a cut payload is corrupt, and this result is larger than ' +
  `toolResultCompression.binaryPayloadMaxTokens (${limit}). Request the data in smaller ` +
  'pieces instead, for example with an offset/length or chunked read tool of the same server, ' +
  'or ask an administrator to raise the limit or exclude this server from compression.';

const getRuntimeConfig = async (): Promise<Required<ToolResultCompressionConfig>> => {
  const cached = getCachedSystemConfig();
  if (cached?.toolResultCompression) {
    return normalizeToolResultCompressionConfig(cached.toolResultCompression);
  }

  const systemConfig = await getSystemConfigDao().get();
  return normalizeToolResultCompressionConfig(systemConfig?.toolResultCompression);
};

const markerFor = (
  metadata: CompressionMetadata,
  originalTokens: number,
  compressedTokens: number,
): string => {
  const attrs: string[] = [
    `strategy=${metadata.strategy}`,
    `original_tokens=${originalTokens}`,
    `compressed_tokens=${compressedTokens}`,
  ];

  if (metadata.omittedItems) attrs.push(`omitted_items=${metadata.omittedItems}`);
  if (metadata.omittedLines) attrs.push(`omitted_lines=${metadata.omittedLines}`);
  if (metadata.omittedMatches) attrs.push(`omitted_matches=${metadata.omittedMatches}`);
  if (metadata.omittedHunks) attrs.push(`omitted_hunks=${metadata.omittedHunks}`);
  if (metadata.omittedEncodedChars) {
    attrs.push(`omitted_base64_chars=${metadata.omittedEncodedChars}`);
  }

  return `[mcphub:compressed-tool-result ${attrs.join(' ')}]`;
};

const tryParseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const detectStrategy = (
  text: string,
  configured: ToolResultCompressionStrategy,
): Exclude<ToolResultCompressionStrategy, 'auto'> => {
  if (configured !== 'auto') return configured;

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (tryParseJson(trimmed) !== undefined) return 'json';
  }
  if (/^(diff --git|diff --combined |diff --cc |--- a\/|@@\s+-\d+)/m.test(text)) {
    return 'diff';
  }
  const lines = text.split(/\r?\n/);
  const sample = lines.slice(0, 80);
  const searchMatches = sample.filter((line) => parseSearchLine(line) !== null).length;
  if (searchMatches >= Math.min(5, Math.max(2, Math.floor(sample.length * 0.35)))) {
    return 'search';
  }
  if (
    sample.some((line) =>
      /\b(ERROR|FAIL|FAILED|FATAL|CRITICAL|WARN|WARNING)\b|Traceback \(most recent call last\)|^\s*at\s+[\w.$]+\(/i.test(
        line,
      ),
    )
  ) {
    return 'log';
  }
  return 'text';
};

const safeStringify = (value: unknown): string => JSON.stringify(value, null, 2);

const stringifyJsonSample = (
  value: unknown,
  maxItems: number,
): { text: string; omitted: number } => {
  if (Array.isArray(value)) {
    const kept = value.slice(0, maxItems);
    return {
      text: safeStringify({
        items: kept,
        omittedItems: Math.max(0, value.length - kept.length),
        totalItems: value.length,
      }),
      omitted: Math.max(0, value.length - kept.length),
    };
  }

  if (!value || typeof value !== 'object') {
    return { text: safeStringify(value), omitted: 0 };
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const output: Record<string, unknown> = {};
  let omitted = 0;

  for (const [key, entryValue] of entries) {
    if (Array.isArray(entryValue)) {
      const kept = entryValue.slice(0, maxItems);
      output[key] = {
        items: kept,
        omittedItems: Math.max(0, entryValue.length - kept.length),
        totalItems: entryValue.length,
      };
      omitted += Math.max(0, entryValue.length - kept.length);
    } else if (entryValue && typeof entryValue === 'object') {
      output[key] = summarizeObject(entryValue as Record<string, unknown>, maxItems);
    } else {
      output[key] = entryValue;
    }
  }

  return { text: safeStringify(output), omitted };
};

const summarizeObject = (
  value: Record<string, unknown>,
  maxItems: number,
): Record<string, unknown> => {
  const output: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (Array.isArray(entryValue)) {
      output[key] = {
        items: entryValue.slice(0, maxItems),
        omittedItems: Math.max(0, entryValue.length - maxItems),
        totalItems: entryValue.length,
      };
    } else if (typeof entryValue === 'string' && entryValue.length > 280) {
      const head = sliceAtCodePoint(entryValue, 180);
      output[key] = `${head} ... ${sliceLastAtCodePoint(entryValue, 80)}`;
    } else {
      output[key] = entryValue;
    }
  }
  return output;
};

const compressJson = (text: string): TextCompressionResult => {
  const parsed = tryParseJson(text);
  if (parsed === undefined) return compressText(text);
  const { text: compressed, omitted } = stringifyJsonSample(parsed, 5);
  return {
    text: compressed,
    metadata: { strategy: 'json', omittedItems: omitted },
  };
};

// Lines that differ only in numbers count as repeats. Paths stay part of the message: two failures
// in two files, or two failed endpoints, are two different failures.
const uniqueByNormalizedMessage = (lines: string[]): string[] => {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const line of lines) {
    const normalized = line
      .toLowerCase()
      .replace(/\b0x[0-9a-f]+\b/g, '0xHEX')
      .replace(/\b\d+\b/g, 'N');
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    output.push(line);
  }
  return output;
};

const compressLog = (text: string): TextCompressionResult => {
  const lines = text.split(/\r?\n/);
  const selected = new Set<number>();
  const importantPattern =
    /\b(ERROR|FAIL|FAILED|FATAL|CRITICAL|WARN|WARNING)\b|Traceback \(most recent call last\)|^\s*at\s+[\w.$]+\(|^\s*File ".*", line \d+|^=+\s*(FAILURES|ERRORS|short test summary info)|^[-=]{5,}$/i;

  lines.forEach((line, index) => {
    if (!importantPattern.test(line)) return;
    for (let i = Math.max(0, index - 2); i <= Math.min(lines.length - 1, index + 3); i += 1) {
      selected.add(i);
    }
  });

  lines.slice(Math.max(0, lines.length - 20)).forEach((_line, offset) => {
    selected.add(Math.max(0, lines.length - 20) + offset);
  });

  const ordered = Array.from(selected).sort((a, b) => a - b);
  const compressedLines = uniqueByNormalizedMessage(ordered.map((index) => lines[index]));
  return {
    text: compressedLines.join('\n'),
    metadata: {
      strategy: 'log',
      omittedLines: Math.max(0, lines.length - compressedLines.length),
    },
  };
};

type SearchLine = {
  file: string;
  line: number;
  body: string;
};

function looksLikePath(candidate: string): boolean {
  if (!/^[^\s"'`<>|;*?]+$/u.test(candidate)) return false;
  if (!/\.[\p{L}\p{N}]{1,10}$/u.test(candidate)) return false;
  let depth = 0;
  for (const char of candidate) {
    if (char === '(') depth += 1;
    else if (char === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

function parseSearchLine(line: string): SearchLine | null {
  if (
    /^(?:\d{4}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2}|\[\d{4}-\d{2}-\d{2}|\[\d{2}:\d{2}:\d{2})/.test(line)
  ) {
    return null;
  }
  // Match lines are `file:line:body`; context lines are `file-line-body`. A file name can contain
  // `-<digits>-` and a body can contain `:<digits>:` (a time such as 12:34:56, or `lib/util.ts:14:5`
  // in a stack trace), so neither form can simply win. A candidate file must look like a path: no
  // whitespace, quote or shell punctuation, parentheses only when balanced (`app/(group)/page.tsx`),
  // any letters including non-Latin ones (`src/中文.ts`), and an extension at the end. The colon form is
  // tried first, so `docs/release-1.2-3-notes.md:7:` keeps its name. When only one form matches the line
  // it is used as before (`Makefile:12:`). When both match and neither file looks like a path, the line
  // is not parsed and stays as it was, rather than inventing a file and a line number.
  const colon = /^(.*?):(\d+):(.*)$/.exec(line);
  const hyphen = /^(.*?)-(\d+)-(.*)$/.exec(line);
  const match =
    [colon, hyphen].find((m) => m && looksLikePath(m[1])) ??
    (colon && hyphen ? null : (colon ?? hyphen));
  if (!match) return null;
  const parsedLine = Number(match[2]);
  if (!Number.isFinite(parsedLine)) return null;
  return { file: match[1], line: parsedLine, body: match[3] };
}

const compressSearch = (text: string): TextCompressionResult => {
  const lines = text.split(/\r?\n/);
  const byFile = new Map<string, SearchLine[]>();
  const passthrough: string[] = [];

  for (const line of lines) {
    const parsed = parseSearchLine(line);
    if (!parsed) {
      if (line.trim()) passthrough.push(line);
      continue;
    }
    const matches = byFile.get(parsed.file) ?? [];
    matches.push(parsed);
    byFile.set(parsed.file, matches);
  }

  if (byFile.size === 0) return compressText(text);

  const output: string[] = passthrough.slice(0, 10);
  let omitted = 0;
  const allFiles = Array.from(byFile.entries());
  const files = allFiles.slice(0, 20);
  const omittedFiles = allFiles.slice(files.length);

  for (const [file, matches] of files) {
    const kept = matches.length <= 6 ? matches : [...matches.slice(0, 4), ...matches.slice(-2)];
    output.push(...kept.map((match) => `${file}:${match.line}:${match.body}`));
    if (matches.length > kept.length) {
      omitted += matches.length - kept.length;
      output.push(`[... ${matches.length - kept.length} more matches in ${file}]`);
    }
  }

  if (omittedFiles.length > 0) {
    const count = omittedFiles.reduce((total, [, matches]) => total + matches.length, 0);
    omitted += count;
    output.push(`[... ${count} more matches in ${omittedFiles.length} more files]`);
  }

  return {
    text: output.join('\n'),
    metadata: { strategy: 'search', omittedMatches: omitted },
  };
};

const compressDiff = (text: string): TextCompressionResult => {
  const lines = text.split(/\r?\n/);
  const keep = new Set<number>();
  // Columns that hold the +/- markers: one, or one per parent in a combined diff (`@@@ ... @@@`).
  let markerColumns = 1;

  lines.forEach((line, index) => {
    const hunkHeader = /^(@@+) /.exec(line);
    if (hunkHeader) markerColumns = hunkHeader[1].length - 1;
    // Only the marker columns decide: the changed text can itself start with + or -, such as the
    // added list item `+- name: app` or the removed SQL comment `--- note`.
    if (
      /^(diff --git|diff --combined |diff --cc |index |--- |\+\+\+ |@@|Binary files|new file mode|deleted file mode)/.test(
        line,
      ) ||
      /[+-]/.test(line.slice(0, markerColumns))
    ) {
      for (let i = Math.max(0, index - 2); i <= Math.min(lines.length - 1, index + 2); i += 1) {
        keep.add(i);
      }
    }
  });

  const ordered = Array.from(keep).sort((a, b) => a - b);
  const output: string[] = [];
  let last = -1;
  let omittedHunks = 0;
  for (const index of ordered) {
    if (last !== -1 && index > last + 1) {
      output.push(`[... ${index - last - 1} diff lines omitted]`);
      omittedHunks += 1;
    }
    output.push(lines[index]);
    last = index;
  }

  return {
    text: output.join('\n'),
    metadata: {
      strategy: 'diff',
      omittedLines: Math.max(0, lines.length - ordered.length),
      omittedHunks,
    },
  };
};

const compressText = (text: string): TextCompressionResult => {
  const lines = text.split(/\r?\n/);
  const keepHead = Math.min(40, Math.ceil(lines.length * 0.35));
  const keepTail = Math.min(30, Math.ceil(lines.length * 0.25));
  const head = lines.slice(0, keepHead);
  const tailStart = Math.max(keepHead, lines.length - keepTail);
  const tail = lines.slice(tailStart);
  const omitted = Math.max(0, tailStart - keepHead);
  const middle = omitted > 0 ? [`[... ${omitted} lines omitted]`] : [];
  return {
    text: [...head, ...middle, ...tail].join('\n'),
    metadata: { strategy: 'text', omittedLines: omitted },
  };
};

const compressByStrategy = (
  text: string,
  strategy: Exclude<ToolResultCompressionStrategy, 'auto'>,
): TextCompressionResult => {
  switch (strategy) {
    case 'json':
      return compressJson(text);
    case 'log':
      return compressLog(text);
    case 'search':
      return compressSearch(text);
    case 'diff':
      return compressDiff(text);
    case 'text':
      return compressText(text);
  }
};

const fitToTokenBudget = async (text: string, maxOutputTokens: number): Promise<string> => {
  if ((await countTokens(text)) <= maxOutputTokens) return text;

  const lines = text.split(/\r?\n/);
  let headCount = Math.min(30, Math.ceil(lines.length * 0.45));
  let tailCount = Math.min(20, Math.ceil(lines.length * 0.25));

  while (headCount > 5 || tailCount > 5) {
    const head = lines.slice(0, headCount);
    const tail = lines.slice(Math.max(headCount, lines.length - tailCount));
    const omitted = Math.max(0, lines.length - head.length - tail.length);
    const candidate = [
      ...head,
      `[... ${omitted} lines omitted to fit output budget]`,
      ...tail,
    ].join('\n');
    if ((await countTokens(candidate)) <= maxOutputTokens) return candidate;
    headCount = Math.max(5, Math.floor(headCount * 0.75));
    tailCount = Math.max(5, Math.floor(tailCount * 0.75));
    if (headCount === 5 && tailCount === 5) break;
  }

  // Four characters per token holds for English prose; Chinese, Japanese, digits or minified code
  // need more tokens for the same length, so shrink the cut until the result really fits.
  let maxChars = maxOutputTokens * 4;
  for (;;) {
    const start = sliceAtCodePoint(text, Math.floor(maxChars * 0.65));
    const end = sliceLastAtCodePoint(text, Math.floor(maxChars * 0.25));
    const candidate = `${start}\n[... content omitted to fit output budget]\n${end}`;
    const tokens = await countTokens(candidate);
    if (tokens <= maxOutputTokens || maxChars < 1) return candidate;
    maxChars = Math.floor(maxChars * Math.min(0.9, maxOutputTokens / tokens));
  }
};

type BlockOutcome = { text: string; refuse?: boolean };

const compressTextBlock = async (
  text: string,
  config: Required<ToolResultCompressionConfig>,
): Promise<BlockOutcome> => {
  const originalTokens = await countTokens(text);
  const belowThreshold = originalTokens < config.minTokens;
  if (belowThreshold && originalTokens <= config.binaryPayloadMaxTokens) return { text };

  const ratio = encodedPayloadRatio(text);
  if (ratio >= ENCODED_DOMINANT_RATIO) {
    // The block *is* encoded data (a file, an image): never shorten it.
    if (originalTokens <= config.binaryPayloadMaxTokens) return { text };
    return {
      text: binaryPayloadTooLargeMessage(originalTokens, config.binaryPayloadMaxTokens),
      refuse: true,
    };
  }

  if (belowThreshold) return { text };

  let source = text;
  let omittedEncodedChars = 0;
  if (ratio > 0) {
    // Encoded data embedded in ordinary output (an inline image in HTML):
    // drop it explicitly instead of letting a cut produce corrupt base64.
    const omitted = omitEmbeddedEncodedRuns(text);
    source = omitted.text;
    omittedEncodedChars = omitted.omitted;
  }

  const strategy = detectStrategy(source, config.strategy);
  const result = compressByStrategy(source, strategy);
  if (omittedEncodedChars) result.metadata.omittedEncodedChars = omittedEncodedChars;
  const fitted = await fitToTokenBudget(result.text, config.maxOutputTokens);
  const compressedTokens = await countTokens(fitted);

  if (compressedTokens >= originalTokens) return { text };

  return { text: `${markerFor(result.metadata, originalTokens, compressedTokens)}\n${fitted}` };
};

export const maybeCompressToolResult = async <T extends ToolResultLike>(
  result: T,
  context: ToolResultCompressionContext = {},
): Promise<T> => {
  if (context.disableResultCompression === true) return result;

  try {
    const config = await getRuntimeConfig();
    if (!config.enabled || result?.isError === true || !Array.isArray(result?.content)) {
      return result;
    }
    if (context.serverName && config.excludedServers.includes(context.serverName)) {
      return result;
    }

    let changed = false;
    let refusal: string | undefined;
    const content = await Promise.all(
      result.content.map(async (block) => {
        if (block?.type !== 'text' || typeof block.text !== 'string') return block;
        const outcome = await compressTextBlock(block.text, config);
        if (outcome.refuse) refusal = outcome.text;
        if (outcome.text === block.text) return block;
        changed = true;
        return { ...block, text: outcome.text };
      }),
    );

    if (refusal !== undefined) {
      // An oversized encoded payload must never reach the client as a
      // "successful" but unusable result: replace it with an explicit error.
      logger.warn('Tool result carries an encoded payload above the binary limit', {
        serverName: context.serverName,
        toolName: context.toolName,
      });
      // Drop structured output as well: an error result carries no data.
      const { structuredContent: _dropped, ...rest } = result as ToolResultLike;
      return { ...rest, isError: true, content: [{ type: 'text', text: refusal }] } as T;
    }

    return changed ? ({ ...result, content } as T) : result;
  } catch (error) {
    logger.warn('Tool result compression failed, returning original result', {
      error: error instanceof Error ? error.message : String(error),
    });
    return result;
  }
};
