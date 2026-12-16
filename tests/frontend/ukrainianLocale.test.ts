import fs from 'fs';
import path from 'path';
import i18next from 'i18next';

const readLocale = (locale: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(process.cwd(), 'locales', `${locale}.json`), 'utf8'));

const flatten = (value: Record<string, unknown>, prefix = ''): Record<string, string> =>
  Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    const name = prefix ? `${prefix}.${key}` : key;
    return typeof item === 'string'
      ? [[name, item]]
      : Object.entries(flatten(item as Record<string, unknown>, name));
  }));

test('Ukrainian catalog preserves every English key and interpolation variable', () => {
  const english = flatten(readLocale('en'));
  const ukrainian = flatten(readLocale('uk'));
  const missingKeys = Object.keys(english).filter((key) => ukrainian[key] === undefined);
  expect(missingKeys).toEqual([]);
  for (const [key, value] of Object.entries(english)) {
    if (value) expect(ukrainian[key]).toBeTruthy();
    expect((ukrainian[key].match(/{{[^}]+}}|\$\{[^}]+\}/g) || []).sort())
      .toEqual((value.match(/{{[^}]+}}|\$\{[^}]+\}/g) || []).sort());
  }
});

test('Ukrainian plural forms cover singular, few and many', async () => {
  const instance = i18next.createInstance();
  await instance.init({ lng: 'uk', resources: { uk: { translation: readLocale('uk') } } });
  expect(instance.t('groups.skillsCountLabel', { count: 1 })).toBe('навичка');
  expect(instance.t('groups.skillsCountLabel', { count: 2 })).toBe('навички');
  expect(instance.t('groups.skillsCountLabel', { count: 5 })).toBe('навичок');
});
