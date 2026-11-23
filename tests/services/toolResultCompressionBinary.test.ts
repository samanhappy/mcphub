import { createHash, randomBytes } from 'crypto';
import {
  containsEncodedBinaryPayload,
  maybeCompressToolResult,
  normalizeToolResultCompressionConfig,
} from '../../src/services/toolResultCompressionService.js';
import { setCachedSystemConfig } from '../../src/utils/systemConfigCache.js';

// What a File Station server returns for one file: JSON with a base64 field.
const fileResult = (bytes: Buffer) =>
  JSON.stringify(
    {
      path: '/homes/user/Files/report.docx',
      encoding: 'base64',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      content: bytes.toString('base64'),
    },
    null,
    2,
  );

// The smart-routing call_tool path wraps the upstream result once more.
const nestedCallToolText = (inner: string) =>
  JSON.stringify({ content: [{ type: 'text', text: inner }] });

const enableCompression = (extra: Record<string, unknown> = {}) =>
  setCachedSystemConfig({
    toolResultCompression: {
      enabled: true,
      minTokens: 2000,
      maxOutputTokens: 1200,
      strategy: 'auto',
      ...extra,
    },
  });

describe('toolResultCompressionService: encoded binary payloads', () => {
  afterEach(() => {
    setCachedSystemConfig(null);
  });

  it('detects base64 file content but not prose, logs or hex digests', () => {
    expect(containsEncodedBinaryPayload(fileResult(randomBytes(1024)))).toBe(true);
    expect(containsEncodedBinaryPayload(nestedCallToolText(fileResult(randomBytes(512))))).toBe(
      true,
    );
    expect(containsEncodedBinaryPayload(randomBytes(400).toString('base64url'))).toBe(true);
    expect(containsEncodedBinaryPayload('word '.repeat(5000))).toBe(false);
    expect(
      containsEncodedBinaryPayload(
        Array.from({ length: 200 }, (_v, i) => `${'a'.repeat(64)} file-${i}.txt`).join('\n'),
      ),
    ).toBe(false);
    expect(containsEncodedBinaryPayload('x'.repeat(5000))).toBe(false);
  });

  it('passes a 16 KiB base64 chunk through unchanged instead of truncating it', async () => {
    enableCompression();
    const chunk = randomBytes(16 * 1024);
    const text = nestedCallToolText(fileResult(chunk));
    const result = { content: [{ type: 'text', text }] };

    const compressed = await maybeCompressToolResult(result, { serverName: 'synology' });

    expect(compressed).toBe(result);
    const outer = JSON.parse(compressed.content[0].text as string);
    const inner = JSON.parse(outer.content[0].text);
    expect(Buffer.from(inner.content, 'base64').equals(chunk)).toBe(true);
  });

  it('turns an oversized base64 result (55 KB DOCX) into an error, never a cut success', async () => {
    enableCompression();
    const docx = randomBytes(55 * 1024);
    const result = {
      content: [{ type: 'text', text: nestedCallToolText(fileResult(docx)) }],
      structuredContent: { content: docx.toString('base64') },
    };

    const compressed = await maybeCompressToolResult(result, {
      serverName: 'synology',
      toolName: 'get_file_content',
    });

    expect(compressed.isError).toBe(true);
    expect(compressed.content).toHaveLength(1);
    const message = compressed.content[0].text as string;
    expect(message).toContain('[mcphub:binary-payload-too-large');
    expect(message).toContain('limit=25000');
    expect(message).toMatch(/smaller\s+pieces/);
    expect(message).not.toContain('compressed-tool-result');
    expect(message.length).toBeLessThan(1000);
    expect('structuredContent' in compressed).toBe(false);
  });

  it('honours a raised binary limit', async () => {
    enableCompression({ binaryPayloadMaxTokens: 500_000 });
    const docx = randomBytes(55 * 1024);
    const result = { content: [{ type: 'text', text: fileResult(docx) }] };

    await expect(maybeCompressToolResult(result)).resolves.toBe(result);
  });

  it('never compresses results of an excluded server', async () => {
    enableCompression({ excludedServers: ['synology-joel'] });
    const big = Array.from({ length: 2000 }, (_v, i) => `log line ${i} with payload`).join('\n');
    const result = { content: [{ type: 'text', text: big }] };

    await expect(maybeCompressToolResult(result, { serverName: 'synology-joel' })).resolves.toBe(
      result,
    );
    const other = await maybeCompressToolResult(result, { serverName: 'other' });
    expect(other.content?.[0].text).toContain('[mcphub:compressed-tool-result');
  });

  it('still compresses ordinary large JSON', async () => {
    enableCompression();
    const items = Array.from({ length: 400 }, (_v, i) => ({ id: i, name: `item ${i}` }));
    const result = { content: [{ type: 'text', text: JSON.stringify(items) }] };

    const compressed = await maybeCompressToolResult(result);

    expect(compressed.content?.[0].text).toContain('strategy=json');
    expect(compressed.isError).toBeUndefined();
  });

  it('normalizes the new settings', () => {
    const config = normalizeToolResultCompressionConfig({
      binaryPayloadMaxTokens: -5,
      excludedServers: [' a ', 'a', '', 7 as unknown as string, 'b'],
    });
    expect(config.binaryPayloadMaxTokens).toBe(25000);
    expect(config.excludedServers).toEqual(['a', 'b']);
    expect(normalizeToolResultCompressionConfig({}).excludedServers).toEqual([]);
  });
});
