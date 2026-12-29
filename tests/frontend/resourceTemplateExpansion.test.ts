import { parseResourceTemplate } from '../../src/utils/resourceTemplateExpansion.js';

describe('dashboard resource template parameters', () => {
  it('collects each variable once and makes only query-only variables optional', () => {
    const parsed = parseResourceTemplate('x://docs/{id:3}{/path*}{?id,q,limit}{&page}');
    expect(parsed.variables).toEqual([
      { name: 'id', required: true, explode: false },
      { name: 'path', required: true, explode: true },
      { name: 'q', required: false, explode: false },
      { name: 'limit', required: false, explode: false },
      { name: 'page', required: false, explode: false },
    ]);
  });

  it.each([
    ['{id}', { id: "a/b %2F!?'()*#&=" }, 'a%2Fb%20%252F%21%3F%27%28%29%2A%23%26%3D'],
    ['{+path}', { path: '/a/b%20c?x=1&y=50% [a]' }, '/a/b%20c?x=1&y=50%25%20[a]'],
    ['{#frag}', { frag: 'a b/c!' }, '#a%20b/c!'],
    ['{.x,y}', { x: 'en', y: 'hi there' }, '.en.hi%20there'],
    ['{/x,y}', { x: '1/2', y: '3' }, '/1%2F2/3'],
    ['{;x,y}', { x: 'a=b', y: '3' }, ';x=a%3Db;y=3'],
    ['{?q,limit}', { q: '', limit: '0' }, '?limit=0'],
    ['{?q,limit}', { q: '雪 +&' }, '?q=%E9%9B%AA%20%2B%26'],
    ['{?q,limit}', {}, ''],
    ['?fixed=1{&limit}', {}, '?fixed=1'],
    ['?fixed=1{&limit}', { limit: '5' }, '?fixed=1&limit=5'],
    ['{name:2}', { name: '😀abc' }, '%F0%9F%98%80a'],
    ['{id:3}', { id: 'a\u2028b' }, 'a%E2%80%A8b'],
    ['{id:3}', { id: 'a\u2029b' }, 'a%E2%80%A9b'],
    ['{id}', { id: 'a\u2028b' }, 'a%E2%80%A8b'],
    ['{id}', { id: 'a\u2029b' }, 'a%E2%80%A9b'],
    ['{+path:2}', { path: '/%E2%82%ACabc' }, '/%E2%82%AC'],
    ['{id,id:1}', { id: 'hi' }, 'hi,h'],
    ['{/path*}', { path: '["a/b","c"]' }, '/a%2Fb/c'],
    ['{/path*}', { path: '["a\\nb","a\\rb"]' }, '/a%0Ab/a%0Db'],
    ['{?tag*}', { tag: '["a","b c"]' }, '?tag=a&tag=b%20c'],
    ['{?options*}', { options: '{"a":"1","b":"two!"}' }, '?a=1&b=two%21'],
    ['{?foo.bar}', { 'foo.bar': 'x' }, '?foo.bar=x'],
    ['{?__proto__,constructor}', {}, ''],
  ] as const)('expands %s', (pattern, values, suffix) => {
    expect(parseResourceTemplate('x://docs/' + pattern).expand(values)).toBe('x://docs/' + suffix);
  });

  it.each([
    '{',
    '}',
    '{}',
    '{a,,b}',
    '{x:0}',
    '{x:12345}',
    '{/a*:2}',
    '{x.}',
    '{=id}',
    '{%zz}',
    'a b',
    '%2',
    'x'.repeat(513),
  ])('rejects a malformed template (%s)', (pattern) => {
    expect(() => parseResourceTemplate('x://docs/' + pattern)).toThrow();
  });

  it.each([
    ['{id}', {}],
    ['{id}', { id: '' }],
    ['{id}', { id: 4 }],
    ['{id}', { id: '\ud800' }],
    ['{id}', { id: 'a\nb' }],
    ['{id}', { id: 'a\rb' }],
    ['{id}', { id: 'a'.repeat(4097) }],
    ['{/list*}', { list: '[1]' }],
    ['{/list*}', { list: '[]' }],
    ['{?q}', { other: 'x' }],
    ['{?q}', null],
  ] as const)('rejects invalid parameters for %s', (pattern, values) => {
    expect(() => parseResourceTemplate('x://docs/' + pattern).expand(values)).toThrow();
  });
});
