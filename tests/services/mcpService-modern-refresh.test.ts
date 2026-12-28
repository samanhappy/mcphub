import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  OMITTED_TTL_FALLBACK_MS,
  recordListFreshness,
  remainingListTtl,
} from '../../src/utils/listFreshness.js';
import { recordUpstreamList } from '../../src/services/upstreamListRefresh.js';
import type { ServerInfo } from '../../src/types/index.js';

const mockCallTool = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
const mockSaveToolsAsVectorEmbeddings = jest.fn().mockResolvedValue(undefined);
const mockRecordCapabilitySnapshot = jest.fn();
const mockLogToolCall = jest.fn().mockResolvedValue(undefined);

jest.mock('../../src/dao/index.js', () => ({
  getGroupDao: jest.fn(() => ({
    findByName: jest.fn(async () => undefined),
    findById: jest.fn(async () => undefined),
  })),
  getServerDao: jest.fn(() => ({
    findAll: jest.fn(async () => []),
    findById: jest.fn(async () => undefined),
  })),
  getSystemConfigDao: jest.fn(() => ({ get: jest.fn(async () => ({})) })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
    findByName: jest.fn(async () => undefined),
  })),
  getBuiltinResourceDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
    findByUri: jest.fn(async () => undefined),
  })),
  getUserDao: jest.fn(() => ({
    findByUsername: jest.fn(async () => ({ username: 'admin', isAdmin: true })),
  })),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: jest.fn(() => ({ filterData: (data: any) => data })),
}));

jest.mock('../../src/services/userContextService.js', () => ({
  UserContextService: {
    getInstance: jest.fn(() => ({
      getCurrentUser: jest.fn(() => ({ username: 'admin', isAdmin: true })),
      hasUser: jest.fn(() => true),
      isAdmin: jest.fn(() => true),
      setCurrentUser: jest.fn(),
      clearCurrentUser: jest.fn(),
      runWithContext: jest.fn((action: () => unknown) => action()),
    })),
  },
}));

jest.mock('../../src/services/requestContextService.js', () => ({
  RequestContextService: {
    getInstance: jest.fn(() => ({
      runWithoutRequestContext: (action: () => unknown) => action(),
      getHostedAuthContext: jest.fn(() => null),
      getBearerKeyContext: jest.fn(() => ({})),
      getGroupContext: jest.fn(),
      getUsernameContext: jest.fn(),
      getKeyKindContext: jest.fn(),
      getRequestContext: jest.fn(() => ({})),
      getBearerKeyExclusions: jest.fn(() => undefined),
      getSessionId: jest.fn(),
      getHeaders: jest.fn(() => undefined),
    })),
  },
}));

jest.mock('../../src/services/sseService.js', () => ({ getGroup: jest.fn(() => '') }));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn().mockResolvedValue(undefined),
  removeToolEmbeddings: jest.fn().mockResolvedValue(undefined),
  saveToolsAsVectorEmbeddings: mockSaveToolsAsVectorEmbeddings,
}));

jest.mock('../../src/services/capabilitySnapshotService.js', () => ({
  prepareCapabilitySnapshot: jest.fn(async () => undefined),
  recordCapabilitySnapshot: mockRecordCapabilitySnapshot,
  flushCapabilitySnapshot: jest.fn(async () => undefined),
  supportsCapabilitySnapshot: jest.fn(() => false),
}));

jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));

jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));
jest.mock('../../src/services/hostedAuthService.js', () => ({
  assertHostedToolAllowed: jest.fn(),
  filterHostedTools: jest.fn((_ctx: any, _name: string, tools: any[]) => tools),
  reserveHostedToolCall: jest.fn().mockResolvedValue(null),
  settleHostedToolCall: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: jest.fn(() => ({
    logToolCall: mockLogToolCall,
  })),
}));
jest.mock('../../src/services/toolResultCompressionService.js', () => ({
  maybeCompressToolResult: jest.fn((r: any) => r),
}));
jest.mock('../../src/services/keepAliveService.js', () => ({
  setupClientKeepAlive: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/services/groupService.js', () => ({
  getServerConfigsInGroup: jest.fn(async () => []),
  getServerConfigInGroup: jest.fn(async () => undefined),
  getServersInGroup: jest.fn(async () => []),
  normalizeGroupServers: jest.fn((servers: any[]) => servers),
  notifyToolChanged: jest.fn(),
}));
jest.mock('../../src/services/proxy.js', () => ({
  normalizeHeaders: jest.fn((h: any) => h),
  createFetchWithProxy: jest.fn(),
  getProxyConfigFromEnv: jest.fn(),
}));
jest.mock('../../src/config/index.js', () => ({
  __esModule: true,
  default: { mcpHubName: 'test', mcpHubVersion: '1.0.0', basePath: '' },
  expandEnvVars: jest.fn((v: string) => v),
  replaceEnvVars: jest.fn((v: any) => v),
  getNameSeparator: jest.fn(() => '-'),
  loadSettings: jest.fn(),
  getSettingsPath: jest.fn(),
}));
jest.mock('../../src/utils/mcpApps.js', () => ({
  MCP_APPS_CAPABILITIES: {},
  filterModelVisibleTools: jest.fn((tools: any[]) => tools),
  hasMcpAppsCapability: jest.fn(() => false),
  isAppOnlyTool: jest.fn(() => false),
  stripMcpAppsMetadata: jest.fn((t: any) => t),
}));
jest.mock('../../src/clients/openapi.js', () => ({ OpenAPIClient: jest.fn() }));
jest.mock('../../src/services/changelogService.js', () => ({
  getChangelogService: jest.fn(() => ({ getChangelog: jest.fn() })),
}));
jest.mock('../../src/services/hostedMode.js', () => ({
  isHostedModeEnabled: jest.fn(() => false),
}));
jest.mock('../../src/services/hostedControlPlaneClient.js', () => ({
  getHostedControlPlaneClient: jest.fn(),
}));

import { withRequestServers } from '../../src/services/mcpRequestScope.js';
import * as mcpService from '../../src/services/mcpService.js';
import { logger } from '../../src/utils/logger.js';

const flushPromises = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

const rawTool = (name: string, description = 'Run ping') => ({
  name,
  description,
  inputSchema: { type: 'object' as const, properties: {} },
});

const makeModernServer = (
  overrides: Partial<ServerInfo> & {
    listTools?: jest.Mock;
    listPrompts?: jest.Mock;
    listResources?: jest.Mock;
  } = {},
): ServerInfo => {
  const { listTools, listPrompts, listResources, ...rest } = overrides;
  const tools = [mcpService.normalizeToolForCache('svc', rawTool('ping'))];
  return {
    name: 'svc',
    owner: 'admin',
    visibility: 'public',
    status: 'connected',
    error: null,
    tools,
    prompts: [],
    resources: [],
    createTime: Date.now(),
    enabled: true,
    client: {
      getProtocolEra: () => 'modern',
      getServerCapabilities: () => ({
        tools: {},
        ...(listPrompts ? { prompts: {} } : {}),
        ...(listResources ? { resources: {} } : {}),
      }),
      listTools: listTools ?? jest.fn(async () => ({ tools: [rawTool('ping')] })),
      listPrompts: listPrompts ?? jest.fn(async () => ({ prompts: [] })),
      listResources: listResources ?? jest.fn(async () => ({ resources: [] })),
      callTool: mockCallTool,
    } as any,
    ...rest,
  };
};

describe('modern upstream list refresh change detection (#1716)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mcpService.setServerInfosForTest([]);
    mockSaveToolsAsVectorEmbeddings.mockResolvedValue(undefined);
    mockCallTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  });

  it('skips embedding sync and snapshot writes when repeated modern tools/list refreshes are unchanged', async () => {
    const listTools = jest.fn(async () => ({ tools: [rawTool('ping')] }));
    const info = makeModernServer({ listTools });
    mcpService.setServerInfosForTest([info]);

    await mcpService.handleCallToolRequest(
      { params: { name: 'svc-ping', arguments: {} } },
      { sessionId: 'session-1' },
    );
    await mcpService.handleCallToolRequest(
      { params: { name: 'svc-ping', arguments: {} } },
      { sessionId: 'session-1' },
    );
    await flushPromises();

    expect(listTools).toHaveBeenCalledTimes(2);
    expect(mockSaveToolsAsVectorEmbeddings).not.toHaveBeenCalled();
    expect(mockRecordCapabilitySnapshot).not.toHaveBeenCalled();
  });

  it('reuses a list recorded with the omitted-ttl fallback until the window expires', async () => {
    const startedAt = 1000;
    const clock = jest.spyOn(performance, 'now').mockReturnValue(startedAt);
    const listTools = jest.fn(async () => {
      const tools = [rawTool('ping')];
      recordListFreshness(tools, 0, clock());
      recordUpstreamList(info.client!, 'tools', OMITTED_TTL_FALLBACK_MS, startedAt);
      return { tools };
    });
    const info = makeModernServer({ listTools });
    mcpService.setServerInfosForTest([info]);

    try {
      await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
      await flushPromises();
      await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
      await flushPromises();
      expect(listTools).toHaveBeenCalledTimes(1);
      expect(remainingListTtl([info.tools], startedAt, startedAt)).toBe(0);

      clock.mockReturnValue(startedAt + OMITTED_TTL_FALLBACK_MS + 1);
      await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
      await flushPromises();
      expect(listTools).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps explicit zero ttl lists stale on every request', async () => {
    const listTools = jest.fn(async () => {
      const tools = [rawTool('ping')];
      const now = performance.now();
      recordListFreshness(tools, 0, now);
      recordUpstreamList(info.client!, 'tools', 0, now);
      return { tools, ttlMs: 0 };
    });
    const info = makeModernServer({ listTools });
    mcpService.setServerInfosForTest([info]);

    await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
    await flushPromises();
    await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
    await flushPromises();
    expect(listTools).toHaveBeenCalledTimes(2);
  });

  it('syncs embeddings and records snapshot when a modern tools/list refresh changes tools', async () => {
    const listTools = jest
      .fn()
      .mockResolvedValueOnce({ tools: [rawTool('ping')] })
      .mockResolvedValueOnce({ tools: [rawTool('ping', 'Updated description')] });
    const info = makeModernServer({ listTools });
    mcpService.setServerInfosForTest([info]);

    await mcpService.handleCallToolRequest(
      { params: { name: 'svc-ping', arguments: {} } },
      { sessionId: 'session-1' },
    );
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).not.toHaveBeenCalled();

    await mcpService.handleCallToolRequest(
      { params: { name: 'svc-ping', arguments: {} } },
      { sessionId: 'session-1' },
    );
    await flushPromises();

    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(1);
    expect(mockRecordCapabilitySnapshot).toHaveBeenCalledTimes(1);
    expect(info.tools[0].description).toBe('Updated description');
  });

  it('preserves list freshness metadata even when refreshed tools are unchanged', async () => {
    const startedAt = performance.now();
    const listTools = jest.fn(async () => {
      const tools = [rawTool('ping')];
      recordListFreshness(tools, 30000, startedAt);
      return { tools };
    });
    const info = makeModernServer({ listTools });
    mcpService.setServerInfosForTest([info]);

    await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
    await flushPromises();

    expect(mockSaveToolsAsVectorEmbeddings).not.toHaveBeenCalled();
    expect(remainingListTtl([info.tools], startedAt, startedAt + 100)).toBeGreaterThan(0);
  });

  it('skips embedding sync and snapshots for unchanged personal-auth modern refreshes and syncs on change', async () => {
    const listTools = jest
      .fn()
      .mockResolvedValueOnce({ tools: [rawTool('ping')] })
      .mockResolvedValueOnce({ tools: [rawTool('ping'), rawTool('pong')] });
    const info = makeModernServer({
      listTools,
      config: { oauth: { identityMode: 'personal' } } as any,
    });

    await withRequestServers([info], () =>
      mcpService.handleListToolsRequest({}, { sessionId: 'session-1' }),
    );
    await flushPromises();

    expect(listTools).toHaveBeenCalledTimes(1);
    expect(mockSaveToolsAsVectorEmbeddings).not.toHaveBeenCalled();
    expect(mockRecordCapabilitySnapshot).not.toHaveBeenCalled();

    await withRequestServers([info], () =>
      mcpService.handleListToolsRequest({}, { sessionId: 'session-1' }),
    );
    await flushPromises();

    expect(listTools).toHaveBeenCalledTimes(2);
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(1);
    expect(mockRecordCapabilitySnapshot).toHaveBeenCalledTimes(1);
    expect(info.tools).toHaveLength(2);
  });

  it('preserves freshness metadata on unchanged prompts and resources refreshes', async () => {
    const startedAt = performance.now();
    const rawPrompt = { name: 'greet', description: 'Greet user' };
    const rawResource = { uri: 'file:///a', name: 'a' };
    const listPrompts = jest.fn(async () => {
      const prompts = [rawPrompt];
      recordListFreshness(prompts, 30000, startedAt);
      return { prompts };
    });
    const listResources = jest.fn(async () => {
      const resources = [rawResource];
      recordListFreshness(resources, 30000, startedAt);
      return { resources };
    });
    const info = makeModernServer({
      listPrompts,
      listResources,
      prompts: [{ name: 'svc-greet', description: 'Greet user' }],
      resources: [{ uri: 'file:///a', name: 'a' }],
    });
    mcpService.setServerInfosForTest([info]);

    await mcpService.handleListPromptsRequest({}, { sessionId: 'session-1' });
    await mcpService.handleListResourcesRequest({}, { sessionId: 'session-1' });

    expect(remainingListTtl([info.prompts], startedAt, startedAt + 100)).toBeGreaterThan(0);
    expect(remainingListTtl([info.resources], startedAt, startedAt + 100)).toBeGreaterThan(0);
  });

  it('retries failed embedding sync on the next identical shared refresh and skips once succeeded', async () => {
    const updatedTools = [rawTool('ping', 'Updated description')];
    const listTools = jest.fn(async () => ({ tools: updatedTools }));
    mockSaveToolsAsVectorEmbeddings
      .mockRejectedValueOnce(new Error('provider timeout'))
      .mockResolvedValueOnce(undefined);
    const info = makeModernServer({ listTools });
    mcpService.setServerInfosForTest([info]);

    await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(1);
    expect(mockRecordCapabilitySnapshot).toHaveBeenCalledTimes(1);

    await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(2);
    expect(mockRecordCapabilitySnapshot).toHaveBeenCalledTimes(1);

    await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(2);
  });

  it('retries failed embedding sync on the next identical personal-auth refresh and skips once succeeded', async () => {
    const updatedTools = [rawTool('ping'), rawTool('pong')];
    const listTools = jest.fn(async () => ({ tools: updatedTools }));
    mockSaveToolsAsVectorEmbeddings
      .mockRejectedValueOnce(new Error('database error'))
      .mockResolvedValueOnce(undefined);
    const info = makeModernServer({
      listTools,
      config: { oauth: { identityMode: 'personal' } } as any,
    });

    await withRequestServers([info], () =>
      mcpService.handleListToolsRequest({}, { sessionId: 'session-1' }),
    );
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(1);
    expect(mockRecordCapabilitySnapshot).toHaveBeenCalledTimes(1);

    await withRequestServers([info], () =>
      mcpService.handleListToolsRequest({}, { sessionId: 'session-1' }),
    );
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(2);
    expect(mockRecordCapabilitySnapshot).toHaveBeenCalledTimes(1);

    await withRequestServers([info], () =>
      mcpService.handleListToolsRequest({}, { sessionId: 'session-1' }),
    );
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(2);
  });

  it('skips duplicate embedding sync while an earlier sync is still in flight, then retries if it fails', async () => {
    const updatedTools = [rawTool('ping', 'Updated description')];
    const listTools = jest.fn(async () => ({ tools: updatedTools }));
    let rejectFirstSave!: (error: Error) => void;
    mockSaveToolsAsVectorEmbeddings
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirstSave = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const info = makeModernServer({ listTools });
    mcpService.setServerInfosForTest([info]);

    await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(1);

    await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(1);

    rejectFirstSave(new Error('provider timeout'));
    await flushPromises();

    await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });
    await flushPromises();
    expect(mockSaveToolsAsVectorEmbeddings).toHaveBeenCalledTimes(2);
  });

  it('falls back to cached tools and logs error details when modern refresh fails during CallToolRequest', async () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const listTools = jest.fn().mockRejectedValue(new Error('HTTP 401 unauthorized'));
    const info = makeModernServer({ listTools });
    mcpService.setServerInfosForTest([info]);

    try {
      const result = await mcpService.handleCallToolRequest(
        { params: { name: 'svc-ping', arguments: {} } },
        { sessionId: 'session-1' },
      );

      expect(result).toEqual({ content: [{ type: 'text', text: 'ok' }] });
      expect(mockCallTool).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to refresh upstream discovery for request',
        expect.objectContaining({
          serverName: 'svc',
          fallbackToCachedSnapshot: true,
          error: expect.objectContaining({ message: 'HTTP 401 unauthorized' }),
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('still excludes failing upstreams from ListToolsRequest and logs error details', async () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const listTools = jest.fn().mockRejectedValue(new Error('upstream 503'));
    const info = makeModernServer({ listTools });
    mcpService.setServerInfosForTest([info]);

    try {
      const result = await mcpService.handleListToolsRequest({}, { sessionId: 'session-1' });

      expect(result.tools).toEqual([]);
      expect(info.status).toBe('connected');
      expect(info.tools).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to refresh upstream discovery for request',
        expect.objectContaining({
          serverName: 'svc',
          fallbackToCachedSnapshot: false,
          error: expect.objectContaining({ message: 'upstream 503' }),
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('classifies unavailable tools on a disconnected visible server as server-disconnected', async () => {
    const info = makeModernServer({ status: 'disconnected', tools: [] });
    mcpService.setServerInfosForTest([info]);

    const result = await mcpService.handleCallToolRequest(
      { params: { name: 'svc-ping', arguments: {} } },
      { sessionId: 'session-1' },
    );

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Error: Tool not available: svc-ping');
    expect(mockLogToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: expect.stringContaining('(reason: server-disconnected)'),
      }),
    );
  });
});
