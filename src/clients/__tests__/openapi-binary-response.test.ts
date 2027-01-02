import { OpenAPIClient } from '../openapi.js';
import type { ServerConfig } from '../../types/index.js';
import {
  decodeOpenApiResponse,
  formatOpenApiToolResult,
  isOpenAPIBinaryResponse,
  summarizeOpenApiResultForAudit,
} from '../../utils/openApiResponse.js';

type TestClient = OpenAPIClient & {
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    operationId: string;
    method: string;
    path: string;
    parameters?: Array<Record<string, unknown>>;
    responses?: Record<string, unknown>;
  }>;
  baseUrl: string;
  httpClient: {
    request: jest.Mock;
  };
};

const SAMPLE_BYTES = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
const SAMPLE_HEX = '00017f80feff';
const SAMPLE_BASE64 = 'AAF/gP7/';

function createClient(
  tools: TestClient['tools'],
  requestImpl: jest.Mock,
  baseUrl = '',
): TestClient {
  const config: ServerConfig = {
    type: 'openapi',
    openapi: {
      schema: {
        openapi: '3.0.3',
        info: { title: 'Binary response test', version: '1.0.0' },
        paths: {},
      },
    },
  };

  const client = new OpenAPIClient(config) as TestClient;
  client.tools = tools;
  client.baseUrl = baseUrl;
  client.httpClient = { request: requestImpl };
  return client;
}

describe('OpenAPIClient - binary response handling (#1877)', () => {
  test('requests arraybuffer and preserves exact non-UTF-8 bytes from ArrayBuffer responses', async () => {
    const arrayBuffer = SAMPLE_BYTES.buffer.slice(
      SAMPLE_BYTES.byteOffset,
      SAMPLE_BYTES.byteOffset + SAMPLE_BYTES.byteLength,
    );
    const requestMock = jest.fn().mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
      data: arrayBuffer,
    });
    const client = createClient(
      [
        {
          name: 'download_sample',
          description: 'Binary fixture',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'download_sample',
          method: 'get',
          path: '/sample.bin',
          responses: {
            '200': {
              description: 'Binary fixture',
              content: {
                'application/octet-stream': {
                  schema: { type: 'string', format: 'binary' },
                },
              },
            },
          },
        },
      ],
      requestMock,
    );

    const result = await client.callTool('download_sample', {});

    expect(requestMock).toHaveBeenCalledWith(
      expect.objectContaining({ responseType: 'arraybuffer' }),
    );
    expect(isOpenAPIBinaryResponse(result)).toBe(true);
    if (!isOpenAPIBinaryResponse(result)) return;

    expect(result.mimeType).toBe('application/octet-stream');
    expect(result.data.toString('hex')).toBe(SAMPLE_HEX);
    expect(result.data.toString('base64')).toBe(SAMPLE_BASE64);

    const mcpResult = formatOpenApiToolResult(result);
    expect(mcpResult).toEqual({
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'openapi://download_sample/sample.bin',
            mimeType: 'application/octet-stream',
            blob: SAMPLE_BASE64,
          },
        },
      ],
    });
  });

  test('honors OpenAPI format:binary declaration when Content-Type header is missing', async () => {
    const requestMock = jest.fn().mockResolvedValue({
      status: 200,
      headers: {},
      data: Buffer.from('%PDF-1.7\nhello', 'ascii'),
    });
    const client = createClient(
      [
        {
          name: 'download_pdf',
          description: 'Download PDF',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'download_pdf',
          method: 'get',
          path: '/report.pdf',
          responses: {
            '200': {
              description: 'PDF file',
              content: {
                'application/pdf': {
                  schema: { type: 'string', format: 'binary' },
                },
              },
            },
          },
        },
      ],
      requestMock,
    );

    const result = await client.callTool('download_pdf', {});
    expect(isOpenAPIBinaryResponse(result)).toBe(true);
    if (!isOpenAPIBinaryResponse(result)) return;
    expect(result.mimeType).toBe('application/pdf');
    expect(result.data.toString('ascii')).toBe('%PDF-1.7\nhello');
  });

  test('falls back to binary when Content-Type is missing and bytes are invalid UTF-8', async () => {
    const requestMock = jest.fn().mockResolvedValue({
      status: 200,
      headers: {},
      data: SAMPLE_BYTES,
    });
    const client = createClient(
      [
        {
          name: 'raw_endpoint',
          description: 'Undeclared binary response',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'raw_endpoint',
          method: 'get',
          path: '/raw',
        },
      ],
      requestMock,
    );

    const result = await client.callTool('raw_endpoint', {});
    expect(isOpenAPIBinaryResponse(result)).toBe(true);
    if (!isOpenAPIBinaryResponse(result)) return;
    expect(result.mimeType).toBe('application/octet-stream');
    expect(result.data).toEqual(SAMPLE_BYTES);
  });

  test('decodes application/problem+json, text/plain with charset, XML, and empty 204 bodies', async () => {
    const jsonRequest = jest.fn().mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'application/problem+json; charset=utf-8' },
      data: Buffer.from(JSON.stringify({ title: 'Notice', count: 3 }), 'utf8'),
    });
    const client = createClient(
      [
        {
          name: 'op',
          description: 'Generic op',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'op',
          method: 'get',
          path: '/op',
        },
      ],
      jsonRequest,
    );

    await expect(client.callTool('op', {})).resolves.toEqual({ title: 'Notice', count: 3 });

    client.httpClient.request.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'text/plain; charset=iso-8859-1' },
      data: Buffer.from([0x43, 0x61, 0x66, 0xe9]), // "Café" in ISO-8859-1
    });
    await expect(client.callTool('op', {})).resolves.toBe('Café');

    client.httpClient.request.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'application/xml' },
      data: Buffer.from('<ok/>', 'utf8'),
    });
    await expect(client.callTool('op', {})).resolves.toBe('<ok/>');

    client.httpClient.request.mockResolvedValueOnce({
      status: 204,
      headers: {},
      data: Buffer.alloc(0),
    });
    await expect(client.callTool('op', {})).resolves.toBe('');
  });

  test.each([
    ['application/openapi+yaml; charset=utf-8', 'openapi: 3.1.0\ninfo:\n  title: Café\n'],
    ['application/jsonl', '{"id":1}\n{"id":2}\n'],
    ['application/x-jsonlines', '{"id":1}\n{"id":2}\n'],
    ['application/json-seq', '\u001e{"id":1}\n\u001e{"id":2}\n'],
    ['application/toml', 'title = "Café"\n'],
    ['application/sql', "SELECT 'Café';\n"],
  ])('returns a %s body as text', async (contentType, body) => {
    const client = createClient(
      [
        {
          name: 'export',
          description: 'Text export',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'export',
          method: 'get',
          path: '/export',
        },
      ],
      jest.fn().mockResolvedValue({
        status: 200,
        headers: { 'content-type': contentType },
        data: Buffer.from(body),
      }),
    );

    await expect(client.callTool('export', {})).resolves.toBe(body);
  });

  test('does not confuse a plain JSON object with a branded binary response', async () => {
    const fakePayload = {
      mimeType: 'application/pdf',
      data: 'not-a-buffer',
      uri: 'https://example.com/fake.pdf',
    };
    const requestMock = jest.fn().mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'application/json' },
      data: Buffer.from(JSON.stringify(fakePayload), 'utf8'),
    });
    const client = createClient(
      [
        {
          name: 'meta',
          description: 'Metadata',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'meta',
          method: 'get',
          path: '/meta',
        },
      ],
      requestMock,
    );

    const result = await client.callTool('meta', {});
    expect(isOpenAPIBinaryResponse(result)).toBe(false);
    expect(formatOpenApiToolResult(result)).toEqual({
      content: [{ type: 'text', text: JSON.stringify(fakePayload) }],
    });
  });

  test('extracts RFC 5987 Content-Disposition filename for audit summary without leaking raw bytes', async () => {
    const requestMock = jest.fn().mockResolvedValue({
      status: 200,
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': "attachment; filename*=UTF-8''quarterly%20report.pdf",
      },
      data: SAMPLE_BYTES,
    });
    const client = createClient(
      [
        {
          name: 'download_report',
          description: 'Download report',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'download_report',
          method: 'get',
          path: '/reports/latest',
        },
      ],
      requestMock,
    );

    const result = await client.callTool('download_report', {});
    expect(summarizeOpenApiResultForAudit(result)).toEqual({
      type: 'binary',
      mimeType: 'application/pdf',
      byteLength: SAMPLE_BYTES.length,
      filename: 'quarterly report.pdf',
      uri: 'openapi://download_report/reports/latest',
    });
  });

  test('decodes Buffer error responses cleanly and still redacts sensitive tokens', async () => {
    const requestMock = jest.fn().mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 401,
        statusText: 'Unauthorized',
        headers: { 'content-type': 'application/json' },
        data: Buffer.from(
          JSON.stringify({
            error: 'invalid_token',
            error_description: 'JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 leaked',
          }),
          'utf8',
        ),
      },
    });
    const client = createClient(
      [
        {
          name: 'download_sample',
          description: 'Download',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'download_sample',
          method: 'get',
          path: '/sample.bin',
        },
      ],
      requestMock,
    );

    await expect(client.callTool('download_sample', {})).rejects.toThrow(
      'API call failed: 401 Unauthorized {"error":"invalid_token","error_description":"JWT [REDACTED] leaked"}',
    );
  });

  test('formats binary error bodies as a safe metadata summary instead of raw bytes', async () => {
    const requestMock = jest.fn().mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 500,
        statusText: 'Internal Server Error',
        headers: { 'content-type': 'application/octet-stream' },
        data: SAMPLE_BYTES,
      },
    });
    const client = createClient(
      [
        {
          name: 'download_sample',
          description: 'Download',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'download_sample',
          method: 'get',
          path: '/sample.bin',
        },
      ],
      requestMock,
    );

    await expect(client.callTool('download_sample', {})).rejects.toThrow(
      'API call failed: 500 Internal Server Error [binary response: application/octet-stream, 6 bytes]',
    );
  });

  test('handles circular oneOf/anyOf/allOf response schemas without overflowing the stack', async () => {
    const recursiveSchema: Record<string, unknown> = { type: 'object' };
    recursiveSchema.oneOf = [recursiveSchema, { type: 'string' }];

    const requestMock = jest.fn().mockResolvedValue({
      status: 200,
      headers: {},
      data: Buffer.from(JSON.stringify({ ok: true }), 'utf8'),
    });
    const client = createClient(
      [
        {
          name: 'recursive_op',
          description: 'Recursive response schema',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'recursive_op',
          method: 'get',
          path: '/recursive',
          responses: {
            '200': {
              description: 'Recursive JSON',
              content: {
                'application/json': { schema: recursiveSchema },
              },
            },
          },
        },
      ],
      requestMock,
    );

    await expect(client.callTool('recursive_op', {})).resolves.toEqual({ ok: true });
  });

  test('preserves JSON/text when Content-Type is omitted on mixed binary+text response specs', async () => {
    const requestMock = jest.fn().mockResolvedValue({
      status: 200,
      headers: {},
      data: Buffer.from('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'utf8'),
    });
    const client = createClient(
      [
        {
          name: 'download_attachment',
          description: 'Download attachment',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'download_attachment',
          method: 'get',
          path: '/attachment',
          responses: {
            '200': {
              description: 'Attachment',
              content: {
                'application/pdf': { schema: { type: 'string', format: 'binary' } },
                'text/calendar': { schema: { type: 'string' } },
              },
            },
          },
        },
      ],
      requestMock,
    );

    await expect(client.callTool('download_attachment', {})).resolves.toBe(
      'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
    );

    client.httpClient.request.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: SAMPLE_BYTES,
    });
    const binaryResult = await client.callTool('download_attachment', {});
    expect(isOpenAPIBinaryResponse(binaryResult)).toBe(true);
    if (!isOpenAPIBinaryResponse(binaryResult)) return;
    expect(binaryResult.mimeType).toBe('application/pdf');
    expect(binaryResult.data).toEqual(SAMPLE_BYTES);
  });

  test.each(['text/plain; charset=utf-8', 'text/html', 'text/json'])(
    'returns JSON served as %s as one JSON text, not as a quoted string',
    (contentType) => {
      const decode = (body: string) =>
        decodeOpenApiResponse(
          { status: 200, headers: { 'content-type': contentType }, data: Buffer.from(body) },
          { name: 'get_item', path: '/item.json' },
          null,
        );

      expect(formatOpenApiToolResult(decode('{\n  "id": 7\n}'))).toEqual({
        content: [{ type: 'text', text: '{"id":7}' }],
      });
      expect(decode('plain words')).toBe('plain words');
    },
  );

  test.each(['application/json', 'text/plain', ''])(
    'keeps integers past Number.MAX_SAFE_INTEGER served as %s unchanged',
    (contentType) => {
      const body =
        '{"id":1867425398122405890,"ids":[-9007199254740993],"big":1e400,"n":42,"x":1.5,"s":"1867425398122405890"}';
      const result = decodeOpenApiResponse(
        {
          status: 200,
          headers: contentType ? { 'content-type': contentType } : {},
          data: Buffer.from(body),
        },
        { name: 'get_order', path: '/orders/{id}' },
        null,
      );

      expect(formatOpenApiToolResult(result)).toEqual({ content: [{ type: 'text', text: body }] });
      expect((result as { n: number }).n).toBe(42);
    },
  );

  test('strips query parameters and fragments from resolvedTarget resource URIs', () => {
    const result = decodeOpenApiResponse(
      {
        status: 200,
        headers: { 'content-type': 'application/pdf' },
        data: SAMPLE_BYTES,
      },
      { name: 'download_file', path: '/files/download' },
      new URL('https://api.example.com/v1/files/download?api_key=supersecret#section'),
    );

    expect(isOpenAPIBinaryResponse(result)).toBe(true);
    if (!isOpenAPIBinaryResponse(result)) return;
    expect(result.uri).toBe('https://api.example.com/v1/files/download');
    expect(formatOpenApiToolResult(result)).toEqual({
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'https://api.example.com/v1/files/download',
            mimeType: 'application/pdf',
            blob: SAMPLE_BASE64,
          },
        },
      ],
    });
  });

  test('stops status-schema lookup at matching 200 declaration instead of falling through to default', async () => {
    const requestMock = jest.fn().mockResolvedValue({
      status: 200,
      headers: {},
      data: Buffer.from(JSON.stringify({ ok: true }), 'utf8'),
    });
    const client = createClient(
      [
        {
          name: 'get_status',
          description: 'Returns JSON on 200, binary on default',
          inputSchema: { type: 'object', properties: {}, required: [] },
          operationId: 'get_status',
          method: 'get',
          path: '/status',
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': { schema: { type: 'object' } },
              },
            },
            default: {
              description: 'Fallback binary',
              content: {
                'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
              },
            },
          },
        },
      ],
      requestMock,
    );

    const result = await client.callTool('get_status', {});
    expect(isOpenAPIBinaryResponse(result)).toBe(false);
    expect(result).toEqual({ ok: true });
  });
});
