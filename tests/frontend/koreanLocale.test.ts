import fs from 'fs';
import path from 'path';

const readLocale = (locale: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(process.cwd(), 'locales', `${locale}.json`), 'utf8'));

const flatten = (value: Record<string, unknown>, prefix = ''): Record<string, string> =>
  Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const name = prefix ? `${prefix}.${key}` : key;
      return typeof item === 'string'
        ? [[name, item]]
        : Object.entries(flatten(item as Record<string, unknown>, name));
    }),
  );

const variables = (value: string): string[] => (value.match(/{{[^}]+}}|\$\{[^}]+\}/g) || []).sort();

describe('Korean translations', () => {
  const english = flatten(readLocale('en'));
  const korean = flatten(readLocale('ko'));

  it('covers every English key', () => {
    const missingKeys = Object.keys(english).filter(
      (key) => korean[key] === undefined || (english[key] && !korean[key]),
    );
    expect(missingKeys).toEqual([]);
  });

  it('preserves interpolation variables', () => {
    const mismatchedKeys = Object.keys(english).filter(
      (key) =>
        korean[key] !== undefined &&
        variables(korean[key]).join() !== variables(english[key]).join(),
    );
    expect(mismatchedKeys).toEqual([]);
  });
});
