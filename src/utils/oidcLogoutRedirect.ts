export const normalizeOidcLogoutRedirectUrl = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;

  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
};
