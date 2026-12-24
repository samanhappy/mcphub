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

export const joinBasePath = (basePath: string | undefined | null, route: string): string => {
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  return `${normalizeBasePath(basePath)}${normalizedRoute}`;
};
