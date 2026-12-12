import fs from 'fs';
import path from 'path';
import { shippedLocales } from '../utils/shippedLocales';

describe('navigation locale strings', () => {
  const requiredNavKeys = [
    'dashboard',
    'servers',
    'groups',
    'market',
    'prompts',
    'resources',
    'users',
    'activity',
    'audit',
    'logs',
    'settings',
    'changePassword',
    'workspace',
    'capabilities',
    'system',
    'account',
    'breadcrumb',
  ];

  const requiredHeaderKeys = ['github', 'documentation'];

  it('provides all navigation and header keys in every supported locale', () => {
    for (const locale of shippedLocales) {
      const localePath = path.join(process.cwd(), 'locales', `${locale}.json`);
      const translations = JSON.parse(fs.readFileSync(localePath, 'utf8'));

      for (const key of requiredNavKeys) {
        expect(translations.nav?.[key]).toBeTruthy();
      }
      for (const key of requiredHeaderKeys) {
        expect(translations.header?.[key]).toBeTruthy();
      }
    }
  });
});
