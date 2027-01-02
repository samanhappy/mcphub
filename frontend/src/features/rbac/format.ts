/**
 * Formats a timestamp in the interface language instead of the browser locale,
 * so a Chinese session never renders `12/6/2026, 6:36:01 PM` next to Chinese
 * labels. i18next can report a pseudo-language such as `cimode`, which
 * `Intl.DateTimeFormat` rejects, so an unusable language falls back to the
 * runtime default rather than throwing inside a table cell.
 */
export const formatDateTime = (value: string | null | undefined, language?: string): string => {
  if (!value) {
    return '—';
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };
  try {
    return new Intl.DateTimeFormat(language || undefined, options).format(parsed);
  } catch {
    return new Intl.DateTimeFormat(undefined, options).format(parsed);
  }
};
