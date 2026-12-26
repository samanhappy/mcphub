import fs from 'fs';
import path from 'path';
import i18next from 'i18next';

const locales = ['ar', 'en', 'es', 'fr', 'ru', 'tr', 'vi', 'zh'];
const countKeys = ['countServer', 'countGroup', 'countUser', 'countTool', 'countEntry'];
const suffixes = ['one', 'few', 'many', 'other'];

describe('count labels', () => {
  it('provides every count label in all supported locales', () => {
    for (const locale of locales) {
      const translations = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), 'locales', `${locale}.json`), 'utf8'),
      );
      for (const key of countKeys) {
        for (const suffix of suffixes) {
          expect(translations.common[`${key}_${suffix}`]).toBeTruthy();
        }
      }
    }
  });

  it.each([
    [0, 'пользователей', 'групп'],
    [1, 'пользователь', 'группа'],
    [2, 'пользователя', 'группы'],
    [5, 'пользователей', 'групп'],
    [11, 'пользователей', 'групп'],
    [21, 'пользователь', 'группа'],
    [22, 'пользователя', 'группы'],
  ])('uses the correct Russian form for %i', async (count, user, group) => {
    const ru = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'locales', 'ru.json'), 'utf8'));
    const i18n = i18next.createInstance();
    await i18n.init({ lng: 'ru', resources: { ru: { translation: ru } } });

    expect(i18n.t('common.countUser', { count })).toBe(user);
    expect(i18n.t('common.countGroup', { count })).toBe(group);
  });

  it.each([
    [0, 'خادم'],
    [1, 'خادم'],
    [2, 'خادمان'],
    [3, 'خوادم'],
    [11, 'خادمًا'],
    [100, 'خادم'],
  ])('uses the correct Arabic form for %i', async (count, server) => {
    const ar = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'locales', 'ar.json'), 'utf8'));
    const i18n = i18next.createInstance();
    await i18n.init({ lng: 'ar', resources: { ar: { translation: ar } } });

    expect(i18n.t('common.countServer', { count })).toBe(server);
  });

  it.each(['en', 'ru'])('chooses singular and plural MCP entity labels in %s', async (lng) => {
    const translation = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'locales', `${lng}.json`), 'utf8'),
    );
    const i18n = i18next.createInstance();
    await i18n.init({ lng, resources: { [lng]: { translation } } });

    expect(i18n.t('groups.promptsCountLabel', { count: 1 })).toBe('Prompt');
    expect(i18n.t('groups.promptsCountLabel', { count: 2 })).toBe('Prompts');
    expect(i18n.t('groups.resourcesCountLabel', { count: 1 })).toBe('Resource');
    expect(i18n.t('groups.resourcesCountLabel', { count: 2 })).toBe('Resources');
  });
});
