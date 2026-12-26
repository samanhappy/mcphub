import fs from 'node:fs';
import path from 'node:path';
import { addToolTag, removeToolTag } from '../../frontend/src/utils/toolTags';
import { SERVER_TAG_MAX_LENGTH } from '../../frontend/src/utils/serverTags';
import { shippedLocales } from '../utils/shippedLocales';

const placeholders = (value: string): string[] => (value.match(/{{.*?}}/g) || []).sort();

describe('toolTags utilities', () => {
  it('adds normalized tool tags and rejects duplicates against inherited server tags', () => {
    expect(addToolTag([], ['Sales', 'erp'], '  sales  ')).toEqual({
      status: 'inherited',
      tag: 'sales',
    });

    expect(addToolTag(['ReadOnly'], ['Sales'], '  readonly ')).toEqual({
      status: 'duplicate',
      tag: 'readonly',
    });

    expect(addToolTag(['ReadOnly'], ['Sales'], '  billing , sales , export ')).toEqual({
      status: 'added',
      tags: ['ReadOnly', 'billing', 'export'],
      skippedInherited: ['sales'],
    });
  });

  it('rejects empty and over-limit tool tags', () => {
    expect(addToolTag([], [], '   ,  ')).toEqual({ status: 'empty' });
    const tooLong = 't'.repeat(SERVER_TAG_MAX_LENGTH + 1);
    expect(addToolTag([], [], tooLong)).toEqual({ status: 'too_long', tag: tooLong });
  });

  it('removes tool-own tags case-insensitively', () => {
    expect(removeToolTag(['ReadOnly', 'Export'], 'readonly')).toEqual(['Export']);
  });
});

describe('tool tag locale keys', () => {
  const requiredKeys = [
    'tags',
    'tagsHelp',
    'tagsPlaceholder',
    'inheritedFromServer',
    'inheritedTagTooltip',
    'tagAlreadyInherited',
    'tagTooLong',
    'tagsSaveFailed',
    'tagsUpdateSuccess',
    'removeTag',
    'addTag',
    'noTags',
  ];

  const english = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'locales', 'en.json'), 'utf8'),
  );
  const translatedKeys = requiredKeys.filter((key) => key !== 'tags');

  it.each(shippedLocales)(
    'provides translated tool tag strings and placeholders in %s.json',
    (locale) => {
      const localePath = path.join(process.cwd(), 'locales', `${locale}.json`);
      const translations = JSON.parse(fs.readFileSync(localePath, 'utf8'));
      for (const key of requiredKeys) {
        expect(typeof translations.tool?.[key]).toBe('string');
        expect(translations.tool[key].trim().length).toBeGreaterThan(0);
        expect(placeholders(translations.tool[key])).toEqual(placeholders(english.tool[key]));
      }
      if (locale !== 'en') {
        for (const key of translatedKeys) {
          expect(translations.tool[key]).not.toBe(english.tool[key]);
        }
      }
    },
  );
});
