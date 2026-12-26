/// <reference types="jest" />

// Regression tests for #1877: OpenAPI tools must preserve binary HTTP responses
// losslessly as MCP resource/image/audio content blocks rather than decoding
// them as UTF-8 text and JSON-stringifying the corrupted string.

const mockLogToolCall = jest.fn().mockResolvedValue(undefined);

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  Client: jest.fn().mockImplementation(() => ({
    connect: jest.fn(),
    close: jest.fn(),
    getServerCapabilities: jest.fn(() => ({ tools: {} })),
    listTools: jest.fn().mockResolvedValue({ tools: [] }),
  })),
  SSEClientTransport: jest.fn(),
  StreamableHTTPClientTransport: jest.fn(),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn(),
}));

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));

jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  registerOAuthClient: jest.fn(),
}));

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));

jest.mock('../../src/services/groupService.js', () => ({
  getServersInGroup: jest.fn(),
  getServerConfigInGroup: jest.fn(),
}));

jest.mock('../../src/services/sseService.js', () => ({
  getGroup: jest.fn(() => ''),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: (data: any[]) => data,
  })),
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));

jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: mockLogToolCall,
  })),
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(() => jest.fn()),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => ({
    findAll: jest.fn(async () => []),
    findById: jest.fn(async () => undefined),
  })),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
    findByName: jest.fn(async () => undefined),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '::'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

import { OpenAPIClient } from '../../src/clients/openapi.js';
import * as mcpService from '../../src/services/mcpService.js';
import type { ServerConfig } from '../../src/types/index.js';

const SERVER_NAME = 'files-api';
const TOOL_NAME = `${SERVER_NAME}::download_sample`;
const SAMPLE_BYTES = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
const SAMPLE_BASE64 = SAMPLE_BYTES.toString('base64'); // 'AAF/gP7/'

type TestOpenAPIClient = OpenAPIClient & {
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    operationId: string;
    method: string;
    path: string;
    responses?: Record<string, unknown>;
  }>;
  httpClient: {
    request: jest.Mock;
  };
};

const createOpenApiClient = (mockResponse: Record<string, unknown>): TestOpenAPIClient => {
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
  const client = new OpenAPIClient(config) as TestOpenAPIClient;
  client.tools = [
    {
      name: 'download_sample',
      description: 'Download binary fixture',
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
  ];
  client.httpClient = {
    request: jest.fn().mockResolvedValue(mockResponse),
  };
  return client;
};

const buildServerInfo = (openApiClient: OpenAPIClient) =>
  ({
    name: SERVER_NAME,
    owner: 'admin',
    visibility: 'public',
    status: 'connected',
    enabled: true,
    error: null,
    tools: [
      {
        name: TOOL_NAME,
        description: 'Download binary fixture',
        inputSchema: { type: 'object', properties: {}, required: [] },
      },
    ],
    prompts: [],
    resources: [],
    resourceTemplates: [],
    openApiClient,
    config: {
      type: 'openapi',
      openapi: {
        schema: {
          openapi: '3.0.3',
          info: { title: 'Binary response test', version: '1.0.0' },
          paths: {},
        },
      },
    },
    createTime: Date.now(),
    lastUsedAt: Date.now(),
  }) as any;

describe('OpenAPI binary response handling through mcpTools (#1877)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    mcpService.setServerInfosForTest([]);
  });

  test('direct tool call returns lossless MCP resource blob for application/octet-stream', async () => {
    const openApiClient = createOpenApiClient({
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
      data: SAMPLE_BYTES,
    });
    mcpService.setServerInfosForTest([buildServerInfo(openApiClient)]);

    const result = (await mcpService.handleCallToolRequest(
      { params: { name: TOOL_NAME, arguments: {} } },
      {},
    )) as any;

    expect(openApiClient.httpClient.request).toHaveBeenCalledWith(
      expect.objectContaining({ responseType: 'arraybuffer' }),
    );
    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toMatchObject({
      type: 'resource',
      resource: {
        mimeType: 'application/octet-stream',
        blob: SAMPLE_BASE64,
      },
    });
    expect(Buffer.from(result.content[0].resource.blob, 'base64')).toEqual(SAMPLE_BYTES);
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'success',
        output: expect.objectContaining({
          type: 'binary',
          mimeType: 'application/octet-stream',
          byteLength: SAMPLE_BYTES.length,
        }),
      }),
    );
  });

  test('smart-routing call_tool path returns lossless MCP resource blob for application/pdf', async () => {
    const pdfBytes = Buffer.concat([Buffer.from('%PDF-1.4\n'), SAMPLE_BYTES, Buffer.from('\n%%EOF')]);
    const openApiClient = createOpenApiClient({
      status: 200,
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="invoice.pdf"',
      },
      data: pdfBytes,
    });
    mcpService.setServerInfosForTest([buildServerInfo(openApiClient)]);

    const result = (await mcpService.handleCallToolRequest(
      {
        params: {
          name: 'call_tool',
          arguments: { toolName: TOOL_NAME, arguments: {} },
        },
      },
      {},
    )) as any;

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toMatchObject({
      type: 'resource',
      resource: {
        mimeType: 'application/pdf',
        blob: pdfBytes.toString('base64'),
      },
    });
    expect(Buffer.from(result.content[0].resource.blob, 'base64')).toEqual(pdfBytes);
  });

  test('returns MCP image block for image/* responses', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const openApiClient = createOpenApiClient({
      status: 200,
      headers: { 'content-type': 'image/png' },
      data: pngBytes,
    });
    mcpService.setServerInfosForTest([buildServerInfo(openApiClient)]);

    const result = (await mcpService.handleCallToolRequest(
      { params: { name: TOOL_NAME, arguments: {} } },
      {},
    )) as any;

    expect(result.content).toEqual([
      {
        type: 'image',
        data: pngBytes.toString('base64'),
        mimeType: 'image/png',
      },
    ]);
  });

  test('returns MCP audio block for audio/* responses', async () => {
    const audioBytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0xff, 0xfb]);
    const openApiClient = createOpenApiClient({
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
      data: audioBytes,
    });
    mcpService.setServerInfosForTest([buildServerInfo(openApiClient)]);

    const result = (await mcpService.handleCallToolRequest(
      { params: { name: TOOL_NAME, arguments: {} } },
      {},
    )) as any;

    expect(result.content).toEqual([
      {
        type: 'audio',
        data: audioBytes.toString('base64'),
        mimeType: 'audio/mpeg',
      },
    ]);
  });

  test('preserves UTF-8 text responses such as text/calendar on the same binary-capable operation', async () => {
    const icsText = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nSUMMARY:Café\r\nEND:VCALENDAR\r\n';
    const openApiClient = createOpenApiClient({
      status: 200,
      headers: { 'content-type': 'text/calendar; charset=utf-8' },
      data: Buffer.from(icsText, 'utf8'),
    });
    mcpService.setServerInfosForTest([buildServerInfo(openApiClient)]);

    const result = (await mcpService.handleCallToolRequest(
      { params: { name: TOOL_NAME, arguments: {} } },
      {},
    )) as any;

    expect(result.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify(icsText),
      },
    ]);
  });

  test('preserves JSON responses unchanged', async () => {
    const payload = { id: 42, status: 'ok' };
    const openApiClient = createOpenApiClient({
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      data: Buffer.from(JSON.stringify(payload), 'utf8'),
    });
    mcpService.setServerInfosForTest([buildServerInfo(openApiClient)]);

    const result = (await mcpService.handleCallToolRequest(
      { params: { name: TOOL_NAME, arguments: {} } },
      {},
    )) as any;

    expect(result.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ]);
  });
});
