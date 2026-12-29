import * as systemConfigCache from '../../src/utils/systemConfigCache.js';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SSEClientTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import fs from 'node:fs';
import { argumentCredentialBindings } from '../../src/utils/credentialTemplate.js';
import { logger } from '../../src/utils/logger.js';
import type { ServerConfig } from '../../src/types/index.js';
import * as ssrf from '../../src/utils/ssrf.js';

const mockBaseFetch = jest.fn(
  async (_url: string | URL, _init?: RequestInit) =>
    ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        cancel: jest.fn(),
      },
    }) as any,
);

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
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
  saveToolsAsVectorEmbeddings: jest.fn(),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({
    filterData: (data: any) => data,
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
    logToolCall: jest.fn(),
  })),
}));

jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/proxy.js', () => ({
  createFetchWithProxy: jest.fn(() => mockBaseFetch),
  getProxyConfigFromEnv: jest.fn(() => undefined),
}));

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => ({
    findAll: jest.fn(async () => []),
    findById: jest.fn(async () => null),
  })),
  getSystemConfigDao: jest.fn(() => ({
    get: jest.fn(async () => ({})),
  })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
  })),
}));

jest.mock('../../src/config/index.js', () => ({
  expandEnvVars: jest.fn((value: string) => value),
  replaceEnvVars: jest.fn((value: any) => value),
  getNameSeparator: jest.fn(() => '-'),
  default: {
    mcpHubName: 'test-hub',
    mcpHubVersion: '1.0.0',
    initTimeout: 60000,
  },
}));

jest.mock('@modelcontextprotocol/client', () => ({
  ...jest.requireActual('@modelcontextprotocol/client'),
  SSEClientTransport: jest.fn().mockImplementation((url: URL, options: any) => ({
    url,
    options,
  })),
  StreamableHTTPClientTransport: jest.fn().mockImplementation((url: URL, options: any) => ({
    url,
    options,
  })),
}));

jest.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: jest.fn(),
}));
import { RequestContextService } from '../../src/services/requestContextService.js';
import {
  createRequestContextAwareFetch,
  createTransportFromConfig,
} from '../../src/services/mcpService.js';

// proxychains4 wrapping is unsupported on Windows by design (see findProxychains4 in mcpService.ts).
const itPosix = process.platform === 'win32' ? it.skip : it;

describe('MCP Service - passthrough headers for upstream MCP transports', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    RequestContextService.getInstance().clearRequestContext();
  });

  afterEach(() => {
    RequestContextService.getInstance().clearRequestContext();
  });

  itPosix(
    'substitutes args credentials after proxy cleaning without logging or modifying the value',
    async () => {
      const config: ServerConfig = {
        type: 'stdio',
        command: 'node',
        args: ['--key={{args.KEY}}', 'prefix;{{args.KEY}}'],
        credentialTemplate: [{ target: 'args', name: 'KEY' }],
        proxy: { enabled: true, configPath: '/test-proxy.conf' },
      };
      const secret = '  "opaque" $HOME ;& {{args.KEY}}  ';
      argumentCredentialBindings.set(config, { KEY: secret });
      const exists = fs.existsSync;
      const check = jest
        .spyOn(fs, 'existsSync')
        .mockImplementation(
          (file) => file === '/usr/bin/proxychains4' || file === '/test-proxy.conf' || exists(file),
        );
      const warn = jest.spyOn(logger, 'warn');
      try {
        await createTransportFromConfig('args-proxy', config);
        expect(StdioClientTransport).toHaveBeenCalledWith(
          expect.objectContaining({
            command: '/usr/bin/proxychains4',
            args: ['-f', '/test-proxy.conf', 'node', `--key=${secret}`, `prefix${secret}`],
          }),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain('opaque');
        expect(config.args).toEqual(['--key={{args.KEY}}', 'prefix;{{args.KEY}}']);
      } finally {
        check.mockRestore();
        warn.mockRestore();
      }
    },
  );

  it('should merge request-context passthrough headers into streamable-http requests', async () => {
    await createTransportFromConfig('demo-streamable', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      headers: {
        Authorization: 'Bearer static-token',
        'X-Static': 'static-value',
      },
      passthroughHeaders: ['Authorization', 'X-Custom-User-Id'],
    });

    const options = (StreamableHTTPClientTransport as jest.Mock).mock.calls[0][1];

    await RequestContextService.getInstance().runWithCustomRequestContext(
      {
        headers: {
          authorization: 'Bearer user-token',
          'x-custom-user-id': 'user-42',
        },
      },
      async () => {
        await options.fetch('https://example.com/mcp', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer static-token',
            'X-Static': 'static-value',
            'Content-Type': 'application/json',
          },
        });
      },
    );

    expect(mockBaseFetch).toHaveBeenCalledWith(
      'https://example.com/mcp',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer static-token',
          'X-Custom-User-Id': 'user-42',
          'X-Static': 'static-value',
          'Content-Type': 'application/json',
        }),
      }),
    );
  });

  it.each([
    new Headers({ Authorization: 'Bearer static-token' }),
    [['authorization', 'Bearer static-token']],
    { authorization: 'Bearer static-token' },
  ] satisfies HeadersInit[])(
    'preserves upstream authorization without forwarding caller credentials for %p',
    async (headers) => {
      const fetch = createRequestContextAwareFetch(mockBaseFetch, ['Authorization']);
      await RequestContextService.getInstance().runWithCustomRequestContext(
        { headers: { authorization: 'Bearer user-token' } },
        () => fetch('https://example.com/mcp', { headers }),
      );
      const sentHeaders = new Headers(mockBaseFetch.mock.calls[0][1]?.headers);
      expect(sentHeaders.get('authorization')).toBe('Bearer static-token');
    },
  );

  it('forwards caller Authorization with the instance opt-in while blocking the hub key', async () => {
    const config = jest.spyOn(systemConfigCache, 'getCachedSystemConfig').mockReturnValue({
      routing: { bearerAuthHeaderName: 'X-Hub-Key', allowAuthorizationPassthrough: true },
    });
    try {
      const fetch = createRequestContextAwareFetch(mockBaseFetch, ['Authorization', 'X-Hub-Key']);
      await RequestContextService.getInstance().runWithCustomRequestContext(
        { headers: { authorization: 'Bearer upstream-user', 'x-hub-key': 'Bearer hub-secret' } },
        () => fetch('https://example.com/mcp', { headers: { Authorization: 'Bearer static' } }),
      );
      const sent = new Headers(mockBaseFetch.mock.calls[0][1]?.headers);
      expect(sent.get('authorization')).toBe('Bearer upstream-user');
      expect(sent.has('x-hub-key')).toBe(false);
    } finally {
      config.mockRestore();
    }
  });

  it('blocks caller credentials from existing configs while forwarding business headers', async () => {
    const names = [
      'Authorization',
      'COOKIE',
      'proxy-authorization',
      'x-auth-token',
      'x-api-key',
      'X-Tenant',
    ];
    const fetch = createRequestContextAwareFetch(mockBaseFetch, names);
    await RequestContextService.getInstance().runWithCustomRequestContext(
      { headers: Object.fromEntries(names.map((name) => [name.toLowerCase(), 'secret'])) },
      () => fetch('https://example.com/mcp'),
    );
    expect(new Headers(mockBaseFetch.mock.calls[0][1]?.headers).get('x-tenant')).toBe('secret');
    for (const name of names.slice(0, -1)) {
      expect(new Headers(mockBaseFetch.mock.calls[0][1]?.headers).has(name)).toBe(false);
    }
  });

  it('should expose passthrough-aware fetch for SSE connect and message requests', async () => {
    await createTransportFromConfig('demo-sse', {
      type: 'sse',
      url: 'https://example.com/sse',
      headers: {
        'X-Static': 'static-value',
      },
      passthroughHeaders: ['Authorization', 'X-Custom-User-Id'],
    });

    const options = (SSEClientTransport as jest.Mock).mock.calls[0][1];

    await RequestContextService.getInstance().runWithCustomRequestContext(
      {
        headers: {
          authorization: 'Bearer user-token',
          'x-custom-user-id': 'user-99',
        },
      },
      async () => {
        await options.eventSourceInit.fetch('https://example.com/sse', {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'X-Static': 'static-value',
          },
        });

        await options.fetch('https://example.com/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
        });
      },
    );

    expect(mockBaseFetch).toHaveBeenNthCalledWith(
      1,
      'https://example.com/sse',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          'X-Custom-User-Id': 'user-99',
          'X-Static': 'static-value',
          Accept: 'text/event-stream',
        }),
      }),
    );

    expect(mockBaseFetch).toHaveBeenNthCalledWith(
      2,
      'https://example.com/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'X-Custom-User-Id': 'user-99',
          'Content-Type': 'application/json',
        }),
      }),
    );
  });

  it('should use the current process working directory for stdio transports', async () => {
    (StdioClientTransport as jest.Mock).mockImplementation(() => ({
      stderr: {
        on: jest.fn(),
      },
    }));

    await createTransportFromConfig('demo-stdio', {
      command: 'npx',
      args: ['@playwright/mcp'],
      env: {
        DEMO_VAR: 'demo',
      },
    });

    expect(StdioClientTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: process.cwd(),
        command: 'npx',
        args: ['@playwright/mcp'],
        env: expect.objectContaining({
          DEMO_VAR: 'demo',
        }),
        stderr: 'pipe',
      }),
    );
  });

  it('should create a stdio transport when command arguments are omitted', async () => {
    (StdioClientTransport as jest.Mock).mockImplementation(() => ({
      stderr: {
        on: jest.fn(),
      },
    }));

    await createTransportFromConfig('demo-stdio-without-args', {
      command: '/usr/bin/some-tool',
    });

    expect(StdioClientTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        command: '/usr/bin/some-tool',
        args: [],
      }),
    );
  });

  it('keeps passthrough Authorization on same-origin redirects and strips it on cross-origin redirects for streamable-http', async () => {
    const config = jest.spyOn(systemConfigCache, 'getCachedSystemConfig').mockReturnValue({
      routing: { bearerAuthHeaderName: 'X-Hub-Key', allowAuthorizationPassthrough: true },
    });
    mockBaseFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: '/v2/mcp' }),
        body: { cancel: jest.fn() },
      } as any)
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://1.1.1.1/mcp' }),
        body: { cancel: jest.fn() },
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: { cancel: jest.fn() },
      } as any);

    try {
      await createTransportFromConfig('redirect-streamable', {
        type: 'streamable-http',
        url: 'https://93.184.216.34/mcp',
        headers: { 'X-Static': 'static-value' },
        passthroughHeaders: ['Authorization', 'X-Custom-User-Id'],
      });

      const options = (StreamableHTTPClientTransport as jest.Mock).mock.calls[0][1];

      await RequestContextService.getInstance().runWithCustomRequestContext(
        {
          headers: {
            authorization: 'Bearer user-secret',
            'x-custom-user-id': 'user-42',
          },
        },
        async () => {
          const response = await options.fetch('https://93.184.216.34/mcp', {
            method: 'POST',
            headers: {
              Authorization: 'Bearer static-token',
              'X-Static': 'static-value',
            },
          });
          expect(response.status).toBe(200);
        },
      );

      expect(mockBaseFetch).toHaveBeenCalledTimes(3);

      const hop1Headers = new Headers(mockBaseFetch.mock.calls[0][1]?.headers);
      expect(mockBaseFetch.mock.calls[0][0]).toBe('https://93.184.216.34/mcp');
      expect(hop1Headers.get('authorization')).toBe('Bearer user-secret');
      expect(hop1Headers.get('x-custom-user-id')).toBe('user-42');
      expect(hop1Headers.get('x-static')).toBe('static-value');

      const hop2Headers = new Headers(mockBaseFetch.mock.calls[1][1]?.headers);
      expect(mockBaseFetch.mock.calls[1][0]).toBe('https://93.184.216.34/v2/mcp');
      expect(hop2Headers.get('authorization')).toBe('Bearer user-secret');
      expect(hop2Headers.get('x-custom-user-id')).toBe('user-42');
      expect(hop2Headers.get('x-static')).toBe('static-value');

      const hop3Headers = new Headers(mockBaseFetch.mock.calls[2][1]?.headers);
      expect(mockBaseFetch.mock.calls[2][0]).toBe('https://1.1.1.1/mcp');
      expect(hop3Headers.has('authorization')).toBe(false);
      expect(hop3Headers.get('x-custom-user-id')).toBe('user-42');
      expect(hop3Headers.get('x-static')).toBe('static-value');
    } finally {
      config.mockRestore();
    }
  });

  it('keeps passthrough Authorization on same-origin redirects and strips it on cross-origin redirects for SSE', async () => {
    const config = jest.spyOn(systemConfigCache, 'getCachedSystemConfig').mockReturnValue({
      routing: { bearerAuthHeaderName: 'X-Hub-Key', allowAuthorizationPassthrough: true },
    });
    const queueRedirectChain = (sameOriginPath: string, crossOriginUrl: string) => {
      mockBaseFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 302,
          headers: new Headers({ location: sameOriginPath }),
          body: { cancel: jest.fn() },
        } as any)
        .mockResolvedValueOnce({
          ok: false,
          status: 302,
          headers: new Headers({ location: crossOriginUrl }),
          body: { cancel: jest.fn() },
        } as any)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: { cancel: jest.fn() },
        } as any);
    };

    try {
      await createTransportFromConfig('redirect-sse', {
        type: 'sse',
        url: 'https://93.184.216.34/sse',
        headers: { 'X-Static': 'static-value' },
        passthroughHeaders: ['Authorization', 'X-Custom-User-Id'],
      });

      const options = (SSEClientTransport as jest.Mock).mock.calls[0][1];

      queueRedirectChain('/v2/sse', 'https://1.1.1.1/sse');
      queueRedirectChain('/v2/messages', 'https://1.1.1.1/messages');

      await RequestContextService.getInstance().runWithCustomRequestContext(
        {
          headers: {
            authorization: 'Bearer sse-user-secret',
            'x-custom-user-id': 'user-99',
          },
        },
        async () => {
          const sseResponse = await options.eventSourceInit.fetch('https://93.184.216.34/sse', {
            method: 'GET',
            headers: { Accept: 'text/event-stream', 'X-Static': 'static-value' },
          });
          expect(sseResponse.status).toBe(200);

          const postResponse = await options.fetch('https://93.184.216.34/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          });
          expect(postResponse.status).toBe(200);
        },
      );

      expect(mockBaseFetch).toHaveBeenCalledTimes(6);

      // SSE connect chain: hop 1 & 2 (same-origin) keep Authorization, hop 3 (cross-origin) strips it
      expect(new Headers(mockBaseFetch.mock.calls[0][1]?.headers).get('authorization')).toBe(
        'Bearer sse-user-secret',
      );
      expect(new Headers(mockBaseFetch.mock.calls[1][1]?.headers).get('authorization')).toBe(
        'Bearer sse-user-secret',
      );
      const sseHop3 = new Headers(mockBaseFetch.mock.calls[2][1]?.headers);
      expect(mockBaseFetch.mock.calls[2][0]).toBe('https://1.1.1.1/sse');
      expect(sseHop3.has('authorization')).toBe(false);
      expect(sseHop3.get('x-custom-user-id')).toBe('user-99');

      // SSE message POST chain: hop 1 & 2 (same-origin) keep Authorization, hop 3 (cross-origin) strips it
      expect(new Headers(mockBaseFetch.mock.calls[3][1]?.headers).get('authorization')).toBe(
        'Bearer sse-user-secret',
      );
      expect(new Headers(mockBaseFetch.mock.calls[4][1]?.headers).get('authorization')).toBe(
        'Bearer sse-user-secret',
      );
      const postHop3 = new Headers(mockBaseFetch.mock.calls[5][1]?.headers);
      expect(mockBaseFetch.mock.calls[5][0]).toBe('https://1.1.1.1/messages');
      expect(postHop3.has('authorization')).toBe(false);
      expect(postHop3.get('x-custom-user-id')).toBe('user-99');
    } finally {
      config.mockRestore();
    }
  });

  it('keeps renamed Authorization on same-origin redirects and strips it on cross-origin redirects for streamable-http and SSE', async () => {
    const config = jest.spyOn(systemConfigCache, 'getCachedSystemConfig').mockReturnValue({
      routing: { bearerAuthHeaderName: 'X-Hub-Key', allowAuthorizationPassthrough: true },
    });

    const queueRedirectChain = (sameOriginPath: string, crossOriginUrl: string) => {
      mockBaseFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 307,
          headers: new Headers({ location: sameOriginPath }),
          body: { cancel: jest.fn() },
        } as any)
        .mockResolvedValueOnce({
          ok: false,
          status: 302,
          headers: new Headers({ location: crossOriginUrl }),
          body: { cancel: jest.fn() },
        } as any)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: { cancel: jest.fn() },
        } as any);
    };

    try {
      await createTransportFromConfig('redirect-renamed-http', {
        type: 'streamable-http',
        url: 'https://93.184.216.34/mcp',
        passthroughHeaders: ['Authorization -> OAI-Sites-Authorization', 'X-Custom-User-Id'],
      });
      await createTransportFromConfig('redirect-renamed-sse', {
        type: 'sse',
        url: 'https://93.184.216.34/sse',
        passthroughHeaders: ['Authorization -> OAI-Sites-Authorization', 'X-Custom-User-Id'],
      });

      const httpOptions = (StreamableHTTPClientTransport as jest.Mock).mock.calls[0][1];
      const sseOptions = (SSEClientTransport as jest.Mock).mock.calls[0][1];

      queueRedirectChain('/v2/mcp', 'https://1.1.1.1/mcp');
      queueRedirectChain('/v2/sse', 'https://1.1.1.1/sse');

      await RequestContextService.getInstance().runWithCustomRequestContext(
        {
          headers: {
            authorization: 'Bearer sites-secret',
            'x-custom-user-id': 'user-42',
          },
        },
        async () => {
          const httpResponse = await httpOptions.fetch('https://93.184.216.34/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          });
          expect(httpResponse.status).toBe(200);

          const sseResponse = await sseOptions.eventSourceInit.fetch('https://93.184.216.34/sse', {
            method: 'GET',
            headers: { Accept: 'text/event-stream' },
          });
          expect(sseResponse.status).toBe(200);
        },
      );

      expect(mockBaseFetch).toHaveBeenCalledTimes(6);

      // Streamable HTTP: hop 1 & 2 (same-origin) keep OAI-Sites-Authorization, hop 3 (cross-origin) strips it
      expect(
        new Headers(mockBaseFetch.mock.calls[0][1]?.headers).get('oai-sites-authorization'),
      ).toBe('Bearer sites-secret');
      expect(
        new Headers(mockBaseFetch.mock.calls[1][1]?.headers).get('oai-sites-authorization'),
      ).toBe('Bearer sites-secret');
      const httpHop3 = new Headers(mockBaseFetch.mock.calls[2][1]?.headers);
      expect(httpHop3.has('oai-sites-authorization')).toBe(false);
      expect(httpHop3.get('x-custom-user-id')).toBe('user-42');

      // SSE: hop 1 & 2 (same-origin) keep OAI-Sites-Authorization, hop 3 (cross-origin) strips it
      expect(
        new Headers(mockBaseFetch.mock.calls[3][1]?.headers).get('oai-sites-authorization'),
      ).toBe('Bearer sites-secret');
      expect(
        new Headers(mockBaseFetch.mock.calls[4][1]?.headers).get('oai-sites-authorization'),
      ).toBe('Bearer sites-secret');
      const sseHop3 = new Headers(mockBaseFetch.mock.calls[5][1]?.headers);
      expect(sseHop3.has('oai-sites-authorization')).toBe(false);
      expect(sseHop3.get('x-custom-user-id')).toBe('user-42');
    } finally {
      config.mockRestore();
    }
  });

  it('preserves redirect-validating dispatcher disposal through createRequestContextAwareFetch and transport.close', async () => {
    const validatingFetch = ssrf.createRedirectValidatingFetch(
      mockBaseFetch,
      false,
      undefined,
      undefined,
      'srv-dispose-unit',
    );
    const disposeSpy = jest.spyOn(validatingFetch, 'dispose');
    const wrapped = createRequestContextAwareFetch(validatingFetch, ['Authorization']);

    await wrapped.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);

    const createdDisposes: jest.SpyInstance[] = [];
    const realCreateRedirectValidatingFetch = ssrf.createRedirectValidatingFetch;
    const factorySpy = jest
      .spyOn(ssrf, 'createRedirectValidatingFetch')
      .mockImplementation((...args) => {
        const fetchFn = realCreateRedirectValidatingFetch(...args);
        createdDisposes.push(jest.spyOn(fetchFn, 'dispose'));
        return fetchFn;
      });
    const httpClose = jest.fn(async () => {});
    const sseClose = jest.fn(async () => {});
    (StreamableHTTPClientTransport as jest.Mock).mockImplementationOnce((url: URL, options: any) => ({
      url,
      options,
      close: httpClose,
    }));
    (SSEClientTransport as jest.Mock).mockImplementationOnce((url: URL, options: any) => ({
      url,
      options,
      close: sseClose,
    }));

    try {
      const httpTransport = await createTransportFromConfig('dispose-streamable', {
        id: 'srv-dispose-http',
        type: 'streamable-http',
        url: 'https://93.184.216.34/mcp',
        passthroughHeaders: ['X-Custom-User-Id'],
      });
      await httpTransport.close();
      await httpTransport.close();
      expect(httpClose).toHaveBeenCalledTimes(1);
      expect(createdDisposes[0]).toHaveBeenCalledTimes(1);

      const sseTransport = await createTransportFromConfig('dispose-sse', {
        id: 'srv-dispose-sse',
        type: 'sse',
        url: 'https://93.184.216.34/sse',
        passthroughHeaders: ['X-Custom-User-Id'],
      });
      await sseTransport.close();
      await sseTransport.close();
      expect(sseClose).toHaveBeenCalledTimes(1);
      expect(createdDisposes[1]).toHaveBeenCalledTimes(1);
    } finally {
      factorySpy.mockRestore();
    }
  });
});
