import type { AxiosResponse } from 'axios';
import type { OpenAPIV3 } from 'openapi-types';
import { parseJsonKeepingNumbers } from './faithfulNumber.js';

/**
 * Response decoding and MCP result formatting for OpenAPI tool calls (#1877).
 *
 * OpenAPI tool requests use Axios `responseType: 'arraybuffer'` so binary HTTP
 * payloads are never silently decoded as UTF-8 (which replaces non-UTF-8 bytes
 * with U+FFFD). Responses are then classified from the actual HTTP
 * `Content-Type` header (with the operation's OpenAPI `responses` declaration
 * as fallback when the header is missing) and converted to lossless MCP content
 * blocks (`image`, `audio`, or `resource` with base64 `blob`) for binary data
 * while preserving existing JSON and text behavior.
 */

const OPENAPI_BINARY_RESPONSE_BRAND = Symbol.for('mcphub.openapi.binaryResponse');

export interface OpenAPIBinaryResponse {
  readonly [OPENAPI_BINARY_RESPONSE_BRAND]: true;
  readonly mimeType: string;
  readonly data: Buffer;
  readonly filename?: string;
  readonly uri: string;
}

export interface OpenAPIBinaryAuditSummary {
  type: 'binary';
  mimeType: string;
  byteLength: number;
  filename?: string;
  uri: string;
}

export interface OpenAPIResponseToolMeta {
  name: string;
  path: string;
  responses?: OpenAPIV3.ResponsesObject;
}

export type OpenAPIMcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string }
  | {
      type: 'resource';
      resource: {
        uri: string;
        mimeType: string;
        blob: string;
      };
    };

const EXPLICIT_TEXT_MEDIA_TYPES = new Set([
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/x-www-form-urlencoded',
  'application/graphql',
  'application/yaml',
  'application/x-yaml',
  'application/ndjson',
  'application/x-ndjson',
  'application/jsonl',
  'application/x-jsonlines',
  'application/json-seq',
  'application/toml',
  'application/sql',
  'application/csv',
]);

export function isOpenAPIBinaryResponse(value: unknown): value is OpenAPIBinaryResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[OPENAPI_BINARY_RESPONSE_BRAND] === true
  );
}

export function createOpenAPIBinaryResponse(params: {
  mimeType: string;
  data: Buffer;
  filename?: string;
  uri: string;
}): OpenAPIBinaryResponse {
  return {
    [OPENAPI_BINARY_RESPONSE_BRAND]: true,
    mimeType: params.mimeType,
    data: params.data,
    ...(params.filename ? { filename: params.filename } : {}),
    uri: params.uri,
  };
}

function getHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }

  const target = name.toLowerCase();
  const maybeGetter = headers as { get?: (key: string) => unknown };
  if (typeof maybeGetter.get === 'function') {
    const val = maybeGetter.get(target);
    if (typeof val === 'string') return val;
    if (Array.isArray(val) && typeof val[0] === 'string') return val[0];
  }

  for (const [key, val] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== target) continue;
    if (typeof val === 'string') return val;
    if (Array.isArray(val) && typeof val[0] === 'string') return val[0];
  }

  return undefined;
}

function parseContentType(header?: string): { mimeType: string; charset?: string } {
  if (!header) {
    return { mimeType: '' };
  }

  const parts = header.split(';').map((part) => part.trim());
  const mimeType = (parts[0] || '').toLowerCase();
  let charset: string | undefined;

  for (let i = 1; i < parts.length; i++) {
    const match = /^charset\s*=\s*"?([^"\s;]+)"?$/i.exec(parts[i]);
    if (match) {
      charset = match[1];
      break;
    }
  }

  return { mimeType, charset };
}

function parseContentDispositionFilename(header?: string): string | undefined {
  if (!header) {
    return undefined;
  }

  const extMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i.exec(header);
  if (extMatch) {
    try {
      const decoded = decodeURIComponent(extMatch[1].trim()).replace(/[\r\n]/g, '');
      if (decoded) return decoded;
    } catch {
      // Fall through to plain filename parsing
    }
  }

  const quotedMatch = /filename\s*=\s*"([^"\r\n]+)"/i.exec(header);
  if (quotedMatch) {
    const filename = quotedMatch[1].trim();
    if (filename) return filename;
  }

  const bareMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(header);
  if (bareMatch) {
    const filename = bareMatch[1].trim();
    if (filename) return filename;
  }

  return undefined;
}

function isJsonMediaType(mimeType: string): boolean {
  return mimeType === 'application/json' || mimeType.endsWith('+json');
}

function isTextMediaType(mimeType: string): boolean {
  if (!mimeType) return false;
  if (mimeType.startsWith('text/')) return true;
  if (EXPLICIT_TEXT_MEDIA_TYPES.has(mimeType)) return true;
  if (mimeType.endsWith('+xml') && !mimeType.startsWith('image/')) return true;
  // RFC 9512, such as `application/openapi+yaml`.
  if (mimeType.endsWith('+yaml')) return true;
  return false;
}

function decodeBufferToText(buffer: Buffer, charset?: string): string {
  if (charset) {
    try {
      return new TextDecoder(charset).decode(buffer);
    } catch {
      // Fall back to UTF-8 if the server advertises an unrecognized charset
    }
  }
  return new TextDecoder('utf-8').decode(buffer);
}

function toBuffer(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function isBinarySchema(schema: unknown, seen = new Set<object>()): boolean {
  if (!schema || typeof schema !== 'object') {
    return false;
  }
  if (seen.has(schema)) {
    return false;
  }
  seen.add(schema);
  const s = schema as Record<string, unknown>;
  if (s.type === 'string' && s.format === 'binary') {
    return true;
  }
  for (const keyword of ['oneOf', 'anyOf', 'allOf'] as const) {
    if (
      Array.isArray(s[keyword]) &&
      (s[keyword] as unknown[]).some((branch) => isBinarySchema(branch, seen))
    ) {
      return true;
    }
  }
  return false;
}

interface DeclaredBinaryMatch {
  mimeType: string;
  onlyBinary: boolean;
}

function findDeclaredBinaryMediaType(
  responses: OpenAPIV3.ResponsesObject | undefined,
  status: number | undefined,
): DeclaredBinaryMatch | undefined {
  if (!responses) {
    return undefined;
  }

  const candidateKeys: string[] = [];
  if (typeof status === 'number' && Number.isFinite(status)) {
    candidateKeys.push(String(status));
    const range = Math.floor(status / 100);
    candidateKeys.push(`${range}XX`, `${range}xx`);
  }
  candidateKeys.push('default');

  for (const key of candidateKeys) {
    const responseObj = responses[key];
    if (!responseObj || '$ref' in responseObj) {
      continue;
    }
    if (!responseObj.content) {
      // Matched the applicable status declaration, and it declares no content.
      return undefined;
    }
    let binaryMime: string | undefined;
    let hasTextOrJson = false;

    for (const [rawMediaType, mediaTypeObj] of Object.entries(responseObj.content)) {
      const bareType = rawMediaType.split(';')[0].trim().toLowerCase();
      if (isBinarySchema(mediaTypeObj?.schema)) {
        binaryMime ??= bareType && bareType !== '*/*' ? bareType : 'application/octet-stream';
      } else if (
        bareType &&
        bareType !== '*/*' &&
        !isJsonMediaType(bareType) &&
        !isTextMediaType(bareType)
      ) {
        binaryMime ??= bareType;
      } else if (bareType) {
        hasTextOrJson = true;
      }
    }

    // Stop at the first matching status declaration (e.g. `200` takes precedence
    // over `2XX` and `default`) instead of falling through to `default`.
    return binaryMime ? { mimeType: binaryMime, onlyBinary: !hasTextOrJson } : undefined;
  }

  return undefined;
}

function buildResourceUri(tool: OpenAPIResponseToolMeta, resolvedTarget: URL | null): string {
  if (resolvedTarget) {
    // Strip query string and fragment so query-based credentials are never echoed.
    return `${resolvedTarget.origin}${resolvedTarget.pathname}`;
  }
  const normalizedPath = tool.path.startsWith('/') ? tool.path : `/${tool.path}`;
  return `openapi://${encodeURIComponent(tool.name)}${normalizedPath}`;
}

export function decodeOpenApiResponse(
  response: Pick<AxiosResponse, 'data' | 'headers' | 'status'>,
  tool: OpenAPIResponseToolMeta,
  resolvedTarget: URL | null,
): unknown {
  const buffer = toBuffer(response.data);
  if (!buffer) {
    // Preserve non-buffer responses (e.g. unit-test mocks returning parsed objects/strings).
    return response.data;
  }

  if (buffer.length === 0) {
    return '';
  }

  const { mimeType, charset } = parseContentType(getHeaderValue(response.headers, 'content-type'));
  const filename = parseContentDispositionFilename(
    getHeaderValue(response.headers, 'content-disposition'),
  );
  const uri = buildResourceUri(tool, resolvedTarget);

  // JSON is often served as text (raw.githubusercontent.com sends `text/plain`).
  // Axios parsed it whatever the header said, until `arraybuffer` turned that off.
  if (isJsonMediaType(mimeType) || isTextMediaType(mimeType)) {
    const text = decodeBufferToText(buffer, charset);
    try {
      return parseJsonKeepingNumbers(text);
    } catch {
      return text;
    }
  }

  if (mimeType && mimeType !== '*/*') {
    return createOpenAPIBinaryResponse({
      mimeType,
      data: buffer,
      filename,
      uri,
    });
  }

  // Missing or wildcard Content-Type: check the OpenAPI response declaration first.
  const declaredBinary = findDeclaredBinaryMediaType(tool.responses, response.status);
  if (declaredBinary?.onlyBinary) {
    return createOpenAPIBinaryResponse({
      mimeType: declaredBinary.mimeType,
      data: buffer,
      filename,
      uri,
    });
  }

  // No exclusive binary declaration and no Content-Type: attempt strict UTF-8
  // decoding (rejecting NUL bytes and invalid UTF-8 sequences) so binary
  // payloads are never silently corrupted with U+FFFD while valid UTF-8/JSON
  // responses still decode normally.
  if (!buffer.includes(0)) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      try {
        return parseJsonKeepingNumbers(text);
      } catch {
        return text;
      }
    } catch {
      // Invalid UTF-8 bytes -> treat as binary below.
    }
  }

  return createOpenAPIBinaryResponse({
    mimeType: declaredBinary?.mimeType ?? 'application/octet-stream',
    data: buffer,
    filename,
    uri,
  });
}

export function formatOpenApiErrorData(responseData: unknown, headers?: unknown): string {
  if (responseData === undefined || responseData === null || responseData === '') {
    return '';
  }

  const buffer = toBuffer(responseData);
  if (buffer) {
    if (buffer.length === 0) {
      return '';
    }
    const { mimeType, charset } = parseContentType(getHeaderValue(headers, 'content-type'));
    const isExplicitBinary =
      Boolean(mimeType) &&
      mimeType !== '*/*' &&
      !isJsonMediaType(mimeType) &&
      !isTextMediaType(mimeType);
    if (isExplicitBinary) {
      return `[binary response: ${mimeType}, ${buffer.length} bytes]`;
    }
    try {
      const text = new TextDecoder(charset, { fatal: true }).decode(buffer);
      // UTF-16 text can contain zero bytes without encoding a NUL character.
      if (!text.includes('\0')) return text;
    } catch {
      // Fall through to binary summary
    }
    return `[binary response: ${mimeType || 'application/octet-stream'}, ${buffer.length} bytes]`;
  }

  if (typeof responseData === 'string') {
    return responseData;
  }

  try {
    return JSON.stringify(responseData);
  } catch {
    return String(responseData);
  }
}

export function formatOpenApiToolResult(result: unknown): { content: OpenAPIMcpContentBlock[] } {
  if (isOpenAPIBinaryResponse(result)) {
    const base64 = result.data.toString('base64');
    if (result.mimeType.startsWith('image/')) {
      return {
        content: [
          {
            type: 'image',
            data: base64,
            mimeType: result.mimeType,
          },
        ],
      };
    }
    if (result.mimeType.startsWith('audio/')) {
      return {
        content: [
          {
            type: 'audio',
            data: base64,
            mimeType: result.mimeType,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'resource',
          resource: {
            uri: result.uri,
            mimeType: result.mimeType,
            blob: base64,
          },
        },
      ],
    };
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(result),
      },
    ],
  };
}

export function summarizeOpenApiResultForAudit(
  result: unknown,
): OpenAPIBinaryAuditSummary | unknown {
  if (!isOpenAPIBinaryResponse(result)) {
    return result;
  }
  return {
    type: 'binary',
    mimeType: result.mimeType,
    byteLength: result.data.length,
    ...(result.filename ? { filename: result.filename } : {}),
    uri: result.uri,
  };
}
