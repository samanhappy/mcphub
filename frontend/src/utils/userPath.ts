// URL parsers collapse standalone dot segments even after encodeURIComponent.
export function userPath(username: string): string | null {
  if (!username || username === '.' || username === '..') return null;
  return '/users/' + encodeURIComponent(username);
}
