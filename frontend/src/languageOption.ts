export function languageOption(code: string) {
  if (typeof Intl.DisplayNames !== 'function') return { code, label: code };
  const nativeName =
    new Intl.DisplayNames(code, {
      type: 'language',
      languageDisplay: 'standard',
    }).of(code) || code;
  return { code, label: nativeName.charAt(0).toLocaleUpperCase(code) + nativeName.slice(1) };
}
