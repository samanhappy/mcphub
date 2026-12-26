import { languageOption } from '../../frontend/src/languageOption';

test('keeps the locale selectable without Intl.DisplayNames', () => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'DisplayNames')!;
  try {
    Object.defineProperty(Intl, 'DisplayNames', { value: undefined });
    expect(languageOption('pt-BR')).toEqual({ code: 'pt-BR', label: 'pt-BR' });
  } finally {
    Object.defineProperty(Intl, 'DisplayNames', descriptor);
  }
});
