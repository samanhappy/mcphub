import { maybeCompressToolResult } from '../../src/services/toolResultCompressionService.js';
import { setCachedSystemConfig } from '../../src/utils/systemConfigCache.js';
import { countTokens } from '../../src/utils/tokenCost.js';

const largeLines = (prefix: string, count: number): string =>
  Array.from(
    { length: count },
    (_value, index) => `${prefix} line ${index} with repeated payload data`,
  ).join('\n');

// A high surrogate with no low one after it, or a low one with no high one before it.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('toolResultCompressionService', () => {
  afterEach(() => {
    setCachedSystemConfig(null);
  });

  it('returns the original result when compression is disabled', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: false,
        minTokens: 1,
        maxOutputTokens: 50,
        strategy: 'text',
      },
    });

    const result = { content: [{ type: 'text', text: largeLines('disabled', 200) }] };
    await expect(maybeCompressToolResult(result)).resolves.toBe(result);
  });

  it('returns the original result for error tool responses', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 50,
        strategy: 'text',
      },
    });

    const result = {
      isError: true,
      content: [{ type: 'text', text: largeLines('error', 200) }],
    };

    await expect(maybeCompressToolResult(result)).resolves.toBe(result);
  });

  it('preserves the full response for an opted-out tool while other tools inherit compression', async () => {
    setCachedSystemConfig({
      toolResultCompression: { enabled: true, minTokens: 1, maxOutputTokens: 160, strategy: 'json' },
    });
    const data = {
      checklistItems: Array.from({ length: 39 }, (_, id) => ({
        id,
        title: `Checklist item ${id} with a long description`,
      })),
    };
    const result = {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data,
    };
    const optedOutTool = { serverName: 'notes', toolName: 'get_note', disableResultCompression: true };

    await expect(maybeCompressToolResult(result, optedOutTool)).resolves.toBe(result);
    const compressed = await maybeCompressToolResult(result, {
      serverName: 'other-notes',
      toolName: 'get_note',
    });
    expect(compressed.content[0].text).toContain('omitted_items=');
  });

  it('leaves small text blocks unchanged below minTokens', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 10_000,
        maxOutputTokens: 50,
        strategy: 'text',
      },
    });

    const result = { content: [{ type: 'text', text: 'small output' }] };
    await expect(maybeCompressToolResult(result)).resolves.toBe(result);
  });

  it('compresses large text blocks with a marker', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 80,
        strategy: 'text',
      },
    });

    const originalText = largeLines('text', 300);
    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: originalText }],
    });

    expect(result.content?.[0].text).toContain('[mcphub:compressed-tool-result');
    expect(result.content?.[0].text).toContain('strategy=text');
    expect(result.content?.[0].text).not.toBe(originalText);
  });

  it('preserves non-text content blocks', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 80,
        strategy: 'text',
      },
    });

    const imageBlock = { type: 'image', data: 'abc123', mimeType: 'image/png' };
    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: largeLines('mixed', 250) }, imageBlock],
    });

    expect(result.content?.[0].text).toContain('strategy=text');
    expect(result.content?.[1]).toEqual(imageBlock);
  });

  it('compresses JSON arrays using the json strategy', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 160,
        strategy: 'json',
      },
    });

    const items = Array.from({ length: 80 }, (_value, index) => ({
      id: index,
      name: `item-${index}`,
      body: largeLines(`body-${index}`, 5),
    }));

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: JSON.stringify(items) }],
    });

    expect(result.content?.[0].text).toContain('strategy=json');
    expect(result.content?.[0].text).toContain('omitted_items=');
  });

  it('does not split a surrogate pair when it shortens a long JSON string', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 2000,
        strategy: 'json',
      },
    });

    // The head cut (180 code units) and the tail cut (80) both fall inside an emoji.
    const note = `a${'\u{1F600}'.repeat(400)}b`;
    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: JSON.stringify({ result: { note } }) }],
    });

    const text = result.content?.[0].text ?? '';
    expect(text).toContain('strategy=json');
    const shortened = JSON.parse(text.slice(text.indexOf('\n') + 1)).result.note as string;
    expect(shortened).toContain(' ... ');
    expect(shortened).not.toMatch(LONE_SURROGATE);
  });

  it('does not split a surrogate pair when it cuts a long line to the output budget', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 50,
        strategy: 'text',
      },
    });

    // One line, so only the character cut can fit it: the head cut (130 code
    // units) and the tail cut (50) both fall inside an emoji.
    const line = `a${'\u{1F600}'.repeat(2000)}b`;
    const result = await maybeCompressToolResult({ content: [{ type: 'text', text: line }] });

    const text = result.content?.[0].text ?? '';
    expect(text).toContain('content omitted to fit output budget');
    expect(text).not.toMatch(LONE_SURROGATE);
  });

  it.each([
    ['Chinese text', '工具返回的结果包含大量中文内容，需要压缩后再交给模型。'.repeat(200)],
    ['numbers', Array.from({ length: 2000 }, (_value, index) => (index * 7919) % 10007).join(',')],
  ])('keeps a long line of %s within the output budget', async (_name, line) => {
    const maxOutputTokens = 300;
    setCachedSystemConfig({
      toolResultCompression: { enabled: true, minTokens: 1, maxOutputTokens, strategy: 'text' },
    });

    const result = await maybeCompressToolResult({ content: [{ type: 'text', text: line }] });

    const [marker, ...body] = (result.content?.[0].text ?? '').split('\n');
    expect(marker).toContain('strategy=text');
    expect(body).toContain('[... content omitted to fit output budget]');
    expect(await countTokens(body.join('\n'))).toBeLessThanOrEqual(maxOutputTokens);
    // The start and the end of the line are both still there.
    expect(line.startsWith(body[0])).toBe(true);
    expect(line.endsWith(body[body.length - 1])).toBe(true);
    expect(body[0].length).toBeGreaterThan(100);
  });

  it('auto-detects search output', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'auto',
      },
    });

    const searchOutput = Array.from(
      { length: 120 },
      (_value, index) => `src/file${index % 3}.ts:${index + 1}:const value${index} = ${index};`,
    ).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    expect(result.content?.[0].text).toContain('strategy=search');
  });

  it('counts and announces the matches of files left out of search output', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 5000,
        strategy: 'search',
      },
    });

    // 30 files with 10 matches each: 20 files are kept, with 6 matches each.
    const searchOutput = Array.from({ length: 300 }, (_value, index) => {
      const file = Math.floor(index / 10);
      return `src/file${file}.ts:${index + 1}:const value${index} = ${index};`;
    }).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    const text = result.content?.[0].text ?? '';
    expect(text.match(/^src\/file\d+\.ts:/gm)).toHaveLength(120);
    expect(text).toContain('omitted_matches=180');
    expect(text).toContain('[... 4 more matches in src/file0.ts]');
    expect(text.endsWith('\n[... 100 more matches in 10 more files]')).toBe(true);
  });

  it('keeps file names that contain -<digits>- intact when compressing search output', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'search',
      },
    });

    const searchOutput = Array.from(
      { length: 60 },
      (_value, index) => `docs/step-1-intro.md:${index + 1}:const value${index} = ${index};`,
    ).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    const text = result.content?.[0].text as string;
    expect(text).toContain('docs/step-1-intro.md:1:const value0 = 0;');
    expect(text).toContain('[... 54 more matches in docs/step-1-intro.md]');
  });

  it('keeps a context line whose body contains :<digits>: grouped under its own file', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'search',
      },
    });

    // Context lines are `file-line-body`; a time such as 12:34:56 in the body must not be taken as the line number.
    const searchOutput = Array.from(
      { length: 60 },
      (_value, index) => `src/app.ts-${index + 1}-const time${index} = "12:34:56";`,
    ).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    const text = result.content?.[0].text as string;
    expect(text).toContain('[... 54 more matches in src/app.ts]');
    expect(text).not.toContain('more matches in src/app.ts-');
  });

  it('keeps a context line whose whitespace-free body holds a file:line:col text under its own file', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'search',
      },
    });

    // Both readings pass the extension and no-whitespace checks; the earlier separator is the file's.
    const searchOutput = Array.from(
      { length: 60 },
      (_value, index) => `src/app.ts-${index + 1}-console.log("lib/util.ts:14:5");`,
    ).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    const text = result.content?.[0].text as string;
    expect(text).toContain('[... 54 more matches in src/app.ts]');
    expect(text).not.toContain('more matches in src/app.ts-');
  });

  it.each([
    ['docs/release-1.2-3-notes.md', 'docs/release-1.2-3-notes.md:7:Release notes'],
    ['dist/app.min-2-x.js', 'dist/app.min-2-x.js:7:var a=1;'],
  ])('keeps the file %s whole on a match line', async (file, line) => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'search',
      },
    });

    const searchOutput = Array.from({ length: 60 }, () => line).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    const text = result.content?.[0].text as string;
    expect(text).toContain(`[... 54 more matches in ${file}]`);
  });

  it.each([
    ['app/(group)/page.tsx', 'app/(group)/page.tsx-${n}-console.log("lib/util.ts:14:5");'],
    ['src/中文.ts', 'src/中文.ts-${n}-const time = "12:34:56";'],
    ['src/a.ts', 'src/a.ts-${n}-foo(bar.ts:14:5'],
  ])('keeps a context line of %s grouped under its own file', async (file, template) => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'search',
      },
    });

    const searchOutput = Array.from({ length: 60 }, (_value, index) =>
      template.replace('${n}', String(index + 1)),
    ).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    const text = result.content?.[0].text as string;
    expect(text).toContain(`[... 54 more matches in ${file}]`);
  });

  it('leaves a line unparsed when both forms match and neither file looks like a path', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'search',
      },
    });

    // Unbalanced parenthesis on the colon side and no extension on the hyphen side: no reliable reading.
    const ambiguous = 'Makefile-12-run(lib/util.ts:14:5';
    // Before, the 60 lines were grouped under an invented file `Makefile-12-run(lib/util.ts`.
    const searchOutput = [
      ...Array.from({ length: 60 }, () => ambiguous),
      ...Array.from({ length: 10 }, (_value, index) => `src/app.ts:${index + 1}:match`),
    ].join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    const text = result.content?.[0].text as string;
    expect(text).toContain(ambiguous);
    expect(text).not.toContain('more matches in Makefile-12-run(lib');
    expect(text).not.toContain('Makefile:12:');
  });

  it('keeps a context line with a stack trace in its body grouped under its own file', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'search',
      },
    });

    // The body ends in `lib/util.ts:14:5)`: the `:` form would take everything before it as the file name.
    const searchOutput = Array.from(
      { length: 60 },
      (_value, index) => `src/app.ts-${index + 1}-  at handler (lib/util.ts:14:5)`,
    ).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    const text = result.content?.[0].text as string;
    expect(text).toContain('[... 54 more matches in src/app.ts]');
  });

  it('still groups the matches of a file whose name contains a space', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'search',
      },
    });

    const searchOutput = Array.from(
      { length: 60 },
      (_value, index) => `docs/my notes.md:${index + 1}:const value${index} = ${index};`,
    ).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: searchOutput }],
    });

    const text = result.content?.[0].text as string;
    expect(text).toContain('[... 54 more matches in docs/my notes.md]');
  });

  it('does not misclassify timestamped logs as search output', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 140,
        strategy: 'auto',
      },
    });

    const logOutput = Array.from({ length: 120 }, (_value, index) => {
      const level = index % 10 === 0 ? 'ERROR' : 'INFO';
      return `2023-10-27 12:34:${String(index % 60).padStart(2, '0')} ${level} src/app.ts:${index + 1}: request ${index}`;
    }).join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: logOutput }],
    });

    expect(result.content?.[0].text).toContain('strategy=log');
    expect(result.content?.[0].text).not.toContain('strategy=search');
  });

  it('keeps every failing file in log output', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 500,
        strategy: 'auto',
      },
    });

    const failures = [
      'FAIL src/auth.test.ts',
      'FAIL src/billing.test.ts',
      'ERROR GET /api/users failed',
      'ERROR GET /api/orders failed',
    ];
    const logOutput = [
      ...failures,
      ...Array.from({ length: 5 }, (_value, index) => `WARN retry ${index} of /api/users`),
      ...Array.from({ length: 200 }, (_value, index) => `INFO step ${index} done`),
    ].join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: logOutput }],
    });

    const [marker, ...body] = (result.content?.[0].text ?? '').split('\n');
    expect(marker).toContain('strategy=log');
    // Repeats that differ only in a number are still folded into one line.
    expect(body).toEqual([...failures, 'WARN retry 0 of /api/users', 'INFO step 0 done']);
  });

  it('auto-detects diff output', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 120,
        strategy: 'auto',
      },
    });

    const diffOutput = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,120 +1,120 @@',
      ...Array.from({ length: 150 }, (_value, index) =>
        index % 3 === 0 ? `+added line ${index}` : ` context line ${index}`,
      ),
    ].join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: diffOutput }],
    });

    expect(result.content?.[0].text).toContain('strategy=diff');
  });

  it('preserves empty added and removed lines in diff output', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 600,
        strategy: 'diff',
      },
    });

    const diffOutput = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,120 +1,120 @@',
      ...Array.from({ length: 40 }, (_value, index) => ` context before ${index}`),
      '-',
      '+',
      '-removed line',
      '+added line',
      ...Array.from({ length: 120 }, (_value, index) => ` context after ${index}`),
    ].join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: diffOutput }],
    });

    expect(result.content?.[0].text).toContain('strategy=diff');
    expect(result.content?.[0].text).toContain('\n-\n');
    expect(result.content?.[0].text).toContain('\n+\n');
  });

  it('keeps changed diff lines whose own text starts with + or -', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 600,
        strategy: 'diff',
      },
    });

    const changed = [
      '---verbose',
      '-- old item',
      ...Array.from({ length: 10 }, (_value, index) => `+- new item ${index}`),
      '+++counter;',
    ];
    const diffOutput = [
      'diff --git a/README.md b/README.md',
      'index 1111111..2222222 100644',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1,162 +1,171 @@',
      ...Array.from({ length: 40 }, (_value, index) => ` context before ${index}`),
      ...changed,
      ...Array.from({ length: 120 }, (_value, index) => ` context after ${index}`),
    ].join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: diffOutput }],
    });

    const text = result.content?.[0].text ?? '';
    expect(text).toContain('strategy=diff');
    expect(text).toContain(changed.join('\n'));
  });

  it('keeps every changed line of a combined diff', async () => {
    setCachedSystemConfig({
      toolResultCompression: {
        enabled: true,
        minTokens: 1,
        maxOutputTokens: 600,
        strategy: 'auto',
      },
    });

    const context = (name: string) =>
      Array.from({ length: 40 }, (_value, index) => `  context ${name} ${index}`);
    const diffOutput = [
      'diff --cc src/a.ts',
      'index 1111111,2222222..3333333',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@@ -1,121 -1,121 +1,122 @@@',
      ...context('one'),
      '++const merged = true;',
      ...context('two'),
      ' +const fromFirstParent = true;',
      ...context('three'),
      '- const fromSecondParent = true;',
      ...context('four'),
    ].join('\n');

    const result = await maybeCompressToolResult({
      content: [{ type: 'text', text: diffOutput }],
    });

    const text = result.content?.[0].text ?? '';
    expect(text).toContain('strategy=diff');
    expect(text).toContain('\n++const merged = true;\n');
    expect(text).toContain('\n +const fromFirstParent = true;\n');
    expect(text).toContain('\n- const fromSecondParent = true;\n');
  });
});
