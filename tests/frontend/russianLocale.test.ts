import fs from 'fs';
import path from 'path';

type TranslationTree = { [key: string]: string | TranslationTree };

function flatten(tree: TranslationTree, prefix = ''): Record<string, string> {
  return Object.entries(tree).reduce<Record<string, string>>((result, [key, value]) => {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      result[fullKey] = value;
    } else {
      Object.assign(result, flatten(value, fullKey));
    }
    return result;
  }, {});
}

describe('Russian translations', () => {
  it('covers English keys and preserves interpolation variables', () => {
    const readLocale = (locale: string): TranslationTree =>
      JSON.parse(fs.readFileSync(path.join(process.cwd(), 'locales', `${locale}.json`), 'utf8'));
    const english = flatten(readLocale('en'));
    const russian = flatten(readLocale('ru'));

    for (const [key, value] of Object.entries(english)) {
      expect(Object.hasOwn(russian, key)).toBe(true);
      expect((russian[key].match(/{{.*?}}/g) || []).sort()).toEqual(
        (value.match(/{{.*?}}/g) || []).sort(),
      );
      if (value) expect(russian[key]).toBeTruthy();
    }
  });

  it('resolves literal translation keys used by the frontend and backend', () => {
    const root = process.cwd();
    const translations = flatten(
      JSON.parse(fs.readFileSync(path.join(root, 'locales', 'ru.json'), 'utf8')),
    );
    const missing: string[] = [];

    const isFrontendExtensionModule = (directory: string): boolean =>
      fs.existsSync(path.join(directory, 'extension.ts')) ||
      fs.existsSync(path.join(directory, 'extension.tsx'));

    const scan = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!isFrontendExtensionModule(file)) {
            scan(file);
          }
        } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
          const source = fs.readFileSync(file, 'utf8');
          const calls = source.matchAll(/\b(?:t|translate)\(\s*['"]([\w.-]+\.[\w.-]+)['"]/g);
          for (const [, key] of calls) {
            if (!Object.hasOwn(translations, key) && !Object.hasOwn(translations, `${key}_one`)) {
              missing.push(`${path.relative(root, file)}: ${key}`);
            }
          }
        }
      }
    };

    scan(path.join(root, 'src'));
    scan(path.join(root, 'frontend', 'src'));
    expect(missing).toEqual([]);
  });

  it('provides newly added messages in every supported locale', () => {
    const keys = [
      'auth.user',
      'common.loading',
      'errors.failedToUpdateRoutingConfig',
      'users.fetchError',
      'api.errors.server_error',
      'api.errors.validation_failed',
      'api.success.login_successful',
      'api.errors.invalid_skill_archive',
      'common.changeLanguage',
      'common.moreActions',
      'settings.bearerKeyNamePlaceholder',
      'settings.toolResultCompressionAuto',
      'settings.toolResultCompressionLog',
      'settings.toolResultCompressionSearch',
      'settings.toolResultCompressionDiff',
      'settings.toolResultCompressionText',
    ];

    for (const locale of ['en', 'es', 'fr', 'ru', 'tr', 'vi', 'zh']) {
      const translations = flatten(
        JSON.parse(fs.readFileSync(path.join(process.cwd(), 'locales', `${locale}.json`), 'utf8')),
      );
      for (const key of keys) {
        expect(translations[key]).toBeTruthy();
      }
    }
  });
});
