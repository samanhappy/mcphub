import type { FetchLike } from './ssrf.js';

const encodeField = (value: string) =>
  value.trim() === value && /^[\t\x20-\x7e]*$/.test(value) && !/^=\?base64\?.*\?=$/.test(value)
    ? value
    : `=?base64?${Buffer.from(value).toString('base64')}?=`;

// The pinned SDK owns Mcp-Name but only derives it for core methods.
export const withMcpEventNameHeader =
  (fetch: FetchLike): FetchLike =>
  (url, init) => {
    const headers = new Headers(init?.headers);
    const method = headers.get('mcp-method');
    if (
      (method !== 'events/subscribe' && method !== 'events/unsubscribe') ||
      typeof init?.body !== 'string'
    )
      return fetch(url, init);
    const { params } = JSON.parse(init.body);
    if (typeof params?.name === 'string') headers.set('Mcp-Name', encodeField(params.name));
    return fetch(url, { ...init, headers });
  };

type HeaderField = { name: string; path: string[] };
const primitiveTypes = ['string', 'integer', 'boolean'];

export function eventHeaderFields(schema: Record<string, unknown>): HeaderField[] | undefined {
  const fields = new Map<string, HeaderField>();
  const visit = (node: unknown, path?: string[]): boolean => {
    if (!node || typeof node !== 'object') return true;
    const value = node as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(value, 'x-mcp-header')) {
      const name = value['x-mcp-header'];
      if (
        !path?.length ||
        typeof name !== 'string' ||
        !/^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/.test(name) ||
        typeof value.type !== 'string' ||
        !primitiveTypes.includes(value.type) ||
        fields.has(name.toLowerCase())
      )
        return false;
      fields.set(name.toLowerCase(), { name, path });
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === 'properties' && child && typeof child === 'object') {
        if (
          !Object.entries(child).every(([property, schema]) =>
            visit(schema, path && [...path, property]),
          )
        )
          return false;
      } else if (key !== 'properties' && !visit(child)) {
        return false;
      }
    }
    return true;
  };
  return visit(schema, []) ? [...fields.values()] : undefined;
}

export function eventParamHeaders(fields: HeaderField[], args: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {};
  for (const { name, path } of fields) {
    let value: unknown = args;
    for (const field of path) {
      value =
        value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, field)
          ? (value as Record<string, unknown>)[field]
          : undefined;
    }
    if (typeof value === 'string' || typeof value === 'boolean' || Number.isSafeInteger(value)) {
      headers[`Mcp-Param-${name}`] = encodeField(String(value));
    }
  }
  return headers;
}
