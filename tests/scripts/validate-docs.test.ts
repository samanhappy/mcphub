import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '../..');

function validate(pages: string[], entries: string[], ...targets: string[]) {
  // Keep the fixture under the project so the copied CLI can resolve its ESM dependencies.
  const dir = fs.mkdtempSync(path.join(root, '.docs-test-'));
  try {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(
      path.join(root, 'scripts/validate-docs.js'),
      path.join(dir, 'scripts/validate-docs.js'),
    );
    for (const page of pages) {
      const file = path.join(dir, 'docs', page + '.mdx');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '# Example');
    }
    const languageNodes = entries.map((entry) => ({
      language: entry.startsWith('zh/') ? 'zh-Hans' : entry.startsWith('vi/') ? 'vi' : 'en',
      tabs: [{ tab: 'Docs', groups: [{ group: 'General', pages: [entry] }] }],
    }));
    fs.writeFileSync(
      path.join(dir, 'docs/docs.json'),
      JSON.stringify({ navigation: { languages: languageNodes } }),
    );
    return spawnSync(process.execPath, ['scripts/validate-docs.js', ...targets], {
      cwd: dir,
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const languages = ['development', 'zh/development', 'vi/development'];

it('accepts pages in every language and shared snippets', () => {
  expect(validate([...languages, 'snippets/intro'], languages).status).toBe(0);
});

it.each(languages)(
  'rejects a navigation entry for %s without its other languages even when all files exist',
  (page) => {
    const result = validate(languages, [page]);
    expect(result.status).toBe(1);
    for (const other of languages.filter((p) => p !== page)) {
      expect(result.stderr).toContain('Missing navigation entry in docs/docs.json: ' + other);
    }
  },
);

it('reports both the missing translations and their broken navigation targets', () => {
  const result = validate(['development'], languages);
  expect(result.status).toBe(1);
  for (const missing of ['zh/development', 'vi/development']) {
    expect(result.stderr).toContain(`Missing translation for development: docs/${missing}.mdx`);
    expect(result.stderr).toContain(`Broken navigation target: docs/${missing}.mdx`);
  }
});

it('reports a page missing in one language once', () => {
  const result = validate(['development', 'zh/development'], ['development', 'zh/development']);
  expect(result.status).toBe(1);
  const errors = result.stderr.split('\n');
  expect(
    errors.filter(
      (line) => line.includes('Missing translation') && line.includes('docs/vi/development.mdx'),
    ),
  ).toHaveLength(1);
  expect(
    errors.filter((line) =>
      line.includes('Missing navigation entry in docs/docs.json: vi/development'),
    ),
  ).toHaveLength(1);
  expect(result.stderr).not.toContain('docs/zh/development.mdx');
});

it('allows syntax-only checks of a single page during translation', () => {
  expect(validate(['development'], ['development'], 'docs/development.mdx').status).toBe(0);
});
