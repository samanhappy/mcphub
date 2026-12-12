/**
 * Normalize and validate an RFC 8707 resource indicator.
 * Resource identifiers must be absolute URIs and must not contain a fragment.
 * The original URI (apart from surrounding whitespace) is retained for exact audience binding.
 */
export const normalizeResourceUri = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;

  const resource = value.trim();
  if (
    !resource ||
    resource.includes('#') ||
    resource.includes('\\') ||
    /%(?![0-9a-fA-F]{2})/.test(resource) ||
    [...resource].some(
      (character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127,
    )
  ) {
    return null;
  }

  try {
    const parsed = new URL(resource);
    if (!parsed.protocol) return null;
  } catch {
    return null;
  }

  return resource;
};
