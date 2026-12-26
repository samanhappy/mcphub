import { userPath } from '../../frontend/src/utils/userPath.js';

it.each(['张三', 'a.b@example.org', 'a/b', 'a?b', 'a#b', 'a\\b', '%2e', '../legacy'])(
  'preserves %s as one user path segment after URL parsing',
  (username) => {
    const url = new URL('/api' + userPath(username), 'https://example.test');
    expect(url.pathname.split('/')).toEqual(['', 'api', 'users', encodeURIComponent(username)]);
    expect(url.search + url.hash).toBe('');
  },
);

it.each(['', '.', '..'])('blocks unaddressable username %j', (username) => {
  expect(userPath(username)).toBeNull();
});
