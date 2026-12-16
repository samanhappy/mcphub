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
    const tabs = entries.map((entry) => ({ groups: [{ pages: [entry] }] }));
    fs.writeFileSync(path.join(dir, 'docs/docs.json'), JSON.stringify({ navigation: { tabs } }));
    return spawnSync(process.execPath, ['scripts/validate-docs.js', ...targets], {
      cwd: dir,
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const pair = ['development', 'zh/development'];

it('accepts bilingual pages and shared snippets', () => {
  expect(validate([...pair, 'snippets/intro'], pair).status).toBe(0);
});

it.each(pair)('rejects an unpaired navigation entry for %s even when both files exist', (page) => {
  const result = validate(pair, [page]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    'Missing navigation entry in docs/docs.json: ' + pair.find((p) => p !== page),
  );
});

it('reports both the missing translation and its broken navigation target', () => {
  const result = validate(['development'], pair);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Missing translation for development: docs/zh/development.mdx');
  expect(result.stderr).toContain('Broken navigation target: docs/zh/development.mdx');
});

it('allows syntax-only checks of a single page during translation', () => {
  expect(validate(['development'], ['development'], 'docs/development.mdx').status).toBe(0);
});
