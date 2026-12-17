import i18n, { type ResourceKey } from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { languageOption } from './languageOption';

const translations = import.meta.glob<ResourceKey>('../../locales/*.json', {
  eager: true,
  import: 'default',
});

const resources = Object.fromEntries(
  Object.entries(translations).map(([path, translation]) => {
    const code = path.slice(path.lastIndexOf('/') + 1, -'.json'.length);
    return [code, { translation }];
  }),
);

export const fallbackLanguage = 'en';
const supportedLanguages = Object.keys(resources).sort();
const codesByLowercase = new Map(supportedLanguages.map((code) => [code.toLowerCase(), code]));

export const languageOptions = supportedLanguages.map(languageOption);

// An unmatched preference must leave later browser preferences eligible for detection.
function matchDetectedLanguage(preference: string): string {
  const normalized = preference.trim().toLowerCase();
  const base = normalized.split('-')[0];
  return codesByLowercase.get(normalized) ?? codesByLowercase.get(base) ?? '';
}

i18n.on('languageChanged', () => {
  const language = i18n.resolvedLanguage ?? fallbackLanguage;
  document.documentElement.lang = language;
  document.documentElement.dir = i18n.dir(language);
});

i18n
  // Detect user language
  .use(LanguageDetector)
  // Pass the i18n instance to react-i18next
  .use(initReactI18next)
  // Initialize i18next
  .init({
    resources,
    supportedLngs: supportedLanguages,
    fallbackLng: fallbackLanguage,
    debug: process.env.NODE_ENV === 'development',

    // Common namespace used for all translations
    defaultNS: 'translation',

    interpolation: {
      escapeValue: false, // React already safe from XSS
    },

    detection: {
      convertDetectedLanguage: matchDetectedLanguage,
      // Order of detection; prioritize localStorage to respect user language choice
      order: ['localStorage', 'cookie', 'navigator', 'htmlTag'],
      // Cache the language in localStorage
      caches: ['localStorage', 'cookie'],
    },
  });

export default i18n;
