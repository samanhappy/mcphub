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
    expect(containsEncodedBinaryPayload('ab, '.repeat(2000))).toBe(false);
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

  it('round-trips MIME-wrapped zero-filled files', async () => {
    enableCompression();
    const bytes = Buffer.alloc(16 * 1024);
    const text = (bytes.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
    const result = { content: [{ type: 'text', text }] };

    const compressed = await maybeCompressToolResult(result);

    expect(compressed).toBe(result);
    expect(Buffer.from(compressed.content[0].text as string, 'base64').equals(bytes)).toBe(true);
  });

  it('enforces the binary limit below the text compression threshold', async () => {
    enableCompression({ minTokens: 10_000, binaryPayloadMaxTokens: 1000 });
    const text = fileResult(Buffer.alloc(16 * 1024));
    const compressed = await maybeCompressToolResult({ content: [{ type: 'text', text }] });

    expect(compressed.isError).toBe(true);
    expect(compressed.content[0].text).toContain('limit=1000');
    const prose = { content: [{ type: 'text', text: 'word '.repeat(3000) }] };
    await expect(maybeCompressToolResult(prose)).resolves.toBe(prose);
  });

  it('honours a raised binary limit', async () => {
    enableCompression({ binaryPayloadMaxTokens: 500_000 });
    const docx = randomBytes(55 * 1024);
    const result = { content: [{ type: 'text', text: fileResult(docx) }] };

    await expect(maybeCompressToolResult(result)).resolves.toBe(result);
  });

  it('never compresses results of an excluded server', async () => {
    enableCompression({ excludedServers: ['files-server'] });
    const big = Array.from({ length: 2000 }, (_v, i) => `log line ${i} with payload`).join('\n');
    const result = { content: [{ type: 'text', text: big }] };

    await expect(maybeCompressToolResult(result, { serverName: 'files-server' })).resolves.toBe(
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

  it('treats zero-filled, MIME-wrapped and late base64 fields as binary', async () => {
    enableCompression();
    const zeros = fileResult(Buffer.alloc(16 * 1024));
    const wrapped = JSON.stringify({
      content: (randomBytes(16 * 1024).toString('base64').match(/.{1,76}/g) ?? []).join('\r\n'),
    });
    const late = JSON.stringify({
      id: 'a'.repeat(300),
      path: '/abc'.repeat(100),
      content: randomBytes(16 * 1024).toString('base64'),
    });
    for (const text of [zeros, wrapped, late, nestedCallToolText(wrapped)]) {
      const result = { content: [{ type: 'text', text }] };
      await expect(maybeCompressToolResult(result)).resolves.toBe(result);
    }
  });

  it('compresses ordinary output with an embedded image, omitting the base64 explicitly', async () => {
    enableCompression();
    const image = randomBytes(300).toString('base64');
    const html = [
      ...Array.from({ length: 3000 }, (_v, i) => `<p>Paragraph ${i} with ordinary page text.</p>`),
      `<img src="data:image/png;base64,${image}">`,
    ].join('\n');
    const result = { content: [{ type: 'text', text: html }] };

    const compressed = await maybeCompressToolResult(result);

    expect(compressed.isError).toBeUndefined();
    const text = compressed.content?.[0].text as string;
    expect(text).toContain('[mcphub:compressed-tool-result');
    expect(text).toContain(`omitted_base64_chars=${image.length}`);
    expect(text).not.toContain(image.slice(0, 100));
  });

  it('keeps ordinary newline-separated lists compressible', async () => {
    enableCompression();
    const hex = (n: number) => createHash('sha256').update(String(n)).digest('hex');
    const lists = [
      Array.from({ length: 3000 }, (_v, i) => hex(i).slice(0, 40)).join('\n'),
      Array.from({ length: 3000 }, (_v, i) => hex(i)).join('\n'),
      Array.from({ length: 3000 }, (_v, i) => `${hex(i).slice(0, 8)}-${hex(i).slice(8, 12)}-4abc-8def-${hex(i).slice(12, 24)}`).join('\n'),
      JSON.stringify(Array.from({ length: 8000 }, (_v, i) => `Item${i}Name`).join('\n')),
    ];
    for (const text of lists) {
      expect(containsEncodedBinaryPayload(text)).toBe(false);
      const compressed = await maybeCompressToolResult({ content: [{ type: 'text', text }] });
      expect(compressed.isError).toBeUndefined();
      expect(compressed.content?.[0].text).toContain('[mcphub:compressed-tool-result');
    }
    expect(containsEncodedBinaryPayload(`start\n${'-'.repeat(2000)}\nend`)).toBe(false);
  });

  it('omits a wrapped attachment embedded in a mail-like text', async () => {
    enableCompression();
    const attachment = randomBytes(6 * 1024).toString('base64');
    const wrapped = (attachment.match(/.{1,76}/g) ?? []).join('\r\n');
    const mail = [
      ...Array.from({ length: 1500 }, (_v, i) => `Line ${i} of an ordinary mail body text.`),
      'Content-Transfer-Encoding: base64',
      '',
      wrapped,
    ].join('\r\n');
    const compressed = await maybeCompressToolResult({ content: [{ type: 'text', text: mail }] });
    const text = compressed.content?.[0].text as string;
    expect(compressed.isError).toBeUndefined();
    expect(text).toContain(`omitted_base64_chars=${attachment.length}`);
    expect(text).not.toContain(attachment.slice(0, 76));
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
