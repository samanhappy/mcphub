import {
  expandUriTemplate,
  extractTemplateVariables,
} from '../../frontend/src/utils/uriTemplate';

describe('uriTemplate', () => {
  it('extracts unique variable names across expressions', () => {
    expect(
      extractTemplateVariables('https://example.com/files/{+path}?limit={limit}&offset={offset}&p={path}'),
    ).toEqual(['path', 'limit', 'offset']);
  });

  it('expands simple Level 1 variables with percent-encoding', () => {
    expect(expandUriTemplate('file:///docs/{name}', { name: 'my report (1).pdf' })).toBe(
      'file:///docs/my%20report%20%281%29.pdf',
    );
  });

  it('expands reserved {+path} without encoding slashes', () => {
    expect(expandUriTemplate('repo://{+path}', { path: 'src/utils/uri template.ts' })).toBe(
      'repo://src/utils/uri%20template.ts',
    );
  });

  it('expands optional query parameters and omits empty ones', () => {
    expect(expandUriTemplate('https://api.test/items{?q,page}', { q: 'a b', page: '' })).toBe(
      'https://api.test/items?q=a%20b',
    );
    expect(expandUriTemplate('https://api.test/items{?q,page}', {})).toBe(
      'https://api.test/items',
    );
  });

  it('expands path segments with {/id}', () => {
    expect(expandUriTemplate('https://api.test/users{/id}', { id: '42' })).toBe(
      'https://api.test/users/42',
    );
  });

  it('supports prefix length modifiers', () => {
    expect(expandUriTemplate('https://api.test/{code:3}', { code: 'abcdef' })).toBe(
      'https://api.test/abc',
    );
  });
});
