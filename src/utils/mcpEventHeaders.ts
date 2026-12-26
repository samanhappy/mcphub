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
      (method !== 'events/stream' &&
        method !== 'events/subscribe' &&
        method !== 'events/unsubscribe') ||
      typeof init?.body !== 'string'
    )
      return fetch(url, init);
    const { params } = JSON.parse(init.body);
    if (typeof params?.name === 'string') headers.set('Mcp-Name', encodeField(params.name));
    return fetch(url, { ...init, headers });
  };

export type EventHeaderField = { name: string; path: string[]; type: string };
const primitiveTypes = ['string', 'integer', 'boolean'];

export function eventHeaderFields(schema: Record<string, unknown>): EventHeaderField[] | undefined {
  const fields = new Map<string, EventHeaderField>();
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
      fields.set(name.toLowerCase(), { name, path, type: value.type });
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

function annotatedEventArguments(fields: EventHeaderField[], args: Record<string, unknown> = {}) {
  return fields.map(({ name, path, type }) => {
    let value: unknown = args;
    for (const field of path) {
      value =
        value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, field)
          ? (value as Record<string, unknown>)[field]
          : undefined;
    }
    const primitive =
      typeof value === 'string' || typeof value === 'boolean' || Number.isSafeInteger(value);
    return { header: `Mcp-Param-${name}`, value: primitive ? String(value) : undefined, type };
  });
}

export function eventParamHeaders(fields: EventHeaderField[], args?: Record<string, unknown>) {
  return Object.fromEntries(
    annotatedEventArguments(fields, args).flatMap(({ header, value }) =>
      value === undefined ? [] : [[header, encodeField(value)]],
    ),
  );
}

function decodeField(value: string): string | undefined {
  if (!value.startsWith('=?base64?') || !value.endsWith('?=')) {
    return /^[\t\x20-\x7e]*$/.test(value) ? value : undefined;
  }
  const encoded = value.slice(9, -2);
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function mismatchedEventHeader(
  headers: Headers,
  eventName: string | undefined,
  fields: EventHeaderField[],
  args: Record<string, unknown> | undefined,
  allowMissing: boolean,
): string | undefined {
  const name = headers.get('Mcp-Name');
  if (eventName === undefined) return name === null ? undefined : 'Mcp-Name';
  if (name === null ? !allowMissing : decodeField(name) !== eventName) return 'Mcp-Name';
  for (const { header, value, type } of annotatedEventArguments(fields, args)) {
    const actual = headers.get(header);
    if (actual === null) {
      if (allowMissing || value === undefined) continue;
      return header;
    }
    if (value === undefined) return header;
    const decoded = decodeField(actual);
    if (decoded === value) continue;
    if (
      type === 'integer' &&
      decoded &&
      /^-?\d+(?:\.0+)?$/.test(decoded) &&
      Number(decoded) === Number(value)
    )
      continue;
    return header;
  }
}
