export const stripTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
};

export const normalizeBasePath = (value?: string | null): string => {
  const trimmed = value?.trim() ?? '';
  if (!trimmed || trimmed === '/') {
    return '';
  }

  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return stripTrailingSlashes(withLeadingSlash);
};

/**
 * Remove a leading path prefix on a segment boundary, or return `undefined`
 * when `path` is not under it. Case-insensitive, like Express route matching.
 */
export const stripPathPrefix = (path: string, prefix: string): string | undefined => {
  if (!prefix || path.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) {
    return undefined;
  }
  const rest = path.slice(prefix.length);
  return !rest || rest.startsWith('/') ? rest : undefined;
};

export const joinBasePath = (basePath: string | undefined | null, route: string): string => {
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  return `${normalizeBasePath(basePath)}${normalizedRoute}`;
};
