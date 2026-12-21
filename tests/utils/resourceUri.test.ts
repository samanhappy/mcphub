import { normalizeResourceUri } from '../../src/utils/resourceUri.js';

describe('normalizeResourceUri', () => {
  it('accepts absolute HTTP(S) resource identifiers without changing their audience', () => {
    expect(normalizeResourceUri('https://mcp.example.com/mcp')).toBe('https://mcp.example.com/mcp');
    const encoded = 'https://mcp.example.com/%7Bid%7D';
    expect(normalizeResourceUri(encoded)).toBe(encoded);
  });

  it('accepts an absolute non-HTTP URI scheme as required by RFC 8707', () => {
    expect(normalizeResourceUri('urn:example:resource')).toBe('urn:example:resource');
  });

  it.each([
    '/mcp',
    '../mcp',
    'https://mcp.example.com/mcp#fragment',
    'https://mcp.example.com/mcp#',
    'https://mcp.example.com/a b',
    'https://mcp.example.com/{id}',
    'https://mcp.example.com/%2',
    'https://mcp.example.com/%zz',
    '',
  ])('rejects malformed resource URI %s', (value) => {
    expect(normalizeResourceUri(value)).toBeNull();
  });

  it('trims surrounding whitespace but rejects whitespace-only values', () => {
    expect(normalizeResourceUri('  https://mcp.example.com/mcp  ')).toBe(
      'https://mcp.example.com/mcp',
    );
    expect(normalizeResourceUri('   ')).toBeNull();
  });
});
