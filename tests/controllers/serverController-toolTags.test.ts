import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Request, Response } from 'express';
import {
  normalizeTagList,
  readStoredToolsTags,
} from '../../src/utils/serverConfigPersistence.js';
import { findToolConfig } from '../../src/utils/toolConfig.js';

const toolsStore: Record<string, Record<string, any>> = {
  erp: {},
};

const mockUpdateTools = jest.fn(async (name: string, tools: any) => {
  toolsStore[name] = JSON.parse(JSON.stringify(tools));
  return true;
});

const controllerServerDao = {
  findById: jest.fn(async (name: string) =>
    toolsStore[name] !== undefined
      ? {
          name,
          owner: 'admin',
          tools: readStoredToolsTags(name, JSON.parse(JSON.stringify(toolsStore[name]))),
        }
      : undefined,
  ),
  updateTools: mockUpdateTools,
};

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getServerDao: jest.fn(() => controllerServerDao),
  getBearerKeyDao: jest.fn(),
  getGroupDao: jest.fn(() => ({ findByName: jest.fn(async () => undefined) })),
  getOAuthClientDao: jest.fn(),
  getOAuthTokenDao: jest.fn(),
  getSystemConfigDao: jest.fn(() => ({ get: jest.fn(async () => ({})) })),
  getUserConfigDao: jest.fn(),
  getUserDao: jest.fn(),
}));
jest.mock('../../src/dao/SystemConfigDao.js', () => ({
  migrateLegacySmartRoutingConfig: jest.fn(),
}));
jest.mock('../../src/dao/index.js', () => ({
  getGroupDao: jest.fn(() => ({
    findByName: jest.fn(async () => undefined),
    findById: jest.fn(async () => undefined),
  })),
  getServerDao: jest.fn(() => controllerServerDao),
  getSystemConfigDao: jest.fn(() => ({ get: jest.fn(async () => ({})) })),
  getBuiltinPromptDao: jest.fn(() => ({
    findEnabled: jest.fn(async () => []),
    findByName: jest.fn(async () => undefined),
  })),
  getBuiltinResourceDao: jest.fn(() => ({ findEnabled: jest.fn(async () => []) })),
  getUserDao: jest.fn(() => ({ findByUsername: jest.fn(async () => undefined) })),
}));

const mockBroadcastToolListChanged = jest.fn();
const mockSyncToolEmbedding = jest.fn();
const mockLiveServer: any = {
  name: 'erp',
  owner: 'admin',
  status: 'connected',
  tools: [
    { name: 'erp-query', description: 'Query', inputSchema: { type: 'object' } },
    { name: 'erp-erp-query', description: 'Prefixed Query', inputSchema: { type: 'object' } },
  ],
  config: { tools: {} },
};

jest.mock('../../src/services/mcpService.js', () => ({
  getServersInfo: jest.fn(),
  getServerToolsForPrincipal: jest.fn(),
  addServer: jest.fn(),
  addOrUpdateServer: jest.fn(),
  removeServer: jest.fn(),
  closeServer: jest.fn(),
  getServerByName: jest.fn((name: string) => (name === 'erp' ? mockLiveServer : undefined)),
  notifyToolChanged: jest.fn(),
  broadcastToolListChanged: mockBroadcastToolListChanged,
  broadcastPromptListChanged: jest.fn(),
  broadcastResourceListChanged: jest.fn(),
  syncToolEmbedding: mockSyncToolEmbedding,
  toggleServerStatus: jest.fn(),
  reconnectServer: jest.fn(),
  waitForServerConnect: jest.fn(),
  reinstallServer: jest.fn(),
  updateServerInfoVisibility: jest.fn(),
  updateServerInfoMetadata: jest.fn(),
  syncServerMetadataEmbedding: jest.fn(),
}));

const mockRecordAuditEvent = jest.fn();
jest.mock('../../src/services/auditService.js', () => ({
  recordAuditEvent: mockRecordAuditEvent,
}));
jest.mock('../../src/services/upstreamOAuthDisconnectService.js', () => ({
  disconnectUpstreamOAuth: jest.fn(),
}));
jest.mock('../../src/services/oauthService.js', () => ({
  initializeAllOAuthClients: jest.fn(),
}));
jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(),
}));

jest.mock('../../src/config/index.js', () => ({
  __esModule: true,
  default: { mcpHubName: 'test', mcpHubVersion: '1.0.0', basePath: '' },
  expandEnvVars: jest.fn((v: string) => v),
  replaceEnvVars: jest.fn((v: any) => v),
  getNameSeparator: jest.fn(() => '-'),
}));

import { updateToolTags } from '../../src/controllers/serverController.js';

const mockRes = () => {
  const res: Partial<Response> = {
    status: jest.fn().mockReturnThis() as any,
    json: jest.fn().mockReturnThis() as any,
  };
  return res as Response;
};

const makeReq = (toolName: string, body: unknown, user: any = { username: 'admin', isAdmin: true }) =>
  ({
    params: { serverName: 'erp', toolName },
    body,
    user,
  }) as unknown as Request;

describe('updateToolTags controller', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    toolsStore.erp = {};
    mockLiveServer.config = { tools: {} };
  });

  it('normalizes, saves, hot-updates runtime, broadcasts, audits, and re-embeds on valid PUT', async () => {
    const res = mockRes();
    await updateToolTags(makeReq('erp-query', { tags: ['  ReadOnly ', 'finance', 'readonly'] }), res);

    expect(mockUpdateTools).toHaveBeenCalledWith('erp', {
      'erp-query': { enabled: true, tags: ['ReadOnly', 'finance'] },
    });
    expect(mockLiveServer.config.tools).toEqual({
      'erp-query': { enabled: true, tags: ['ReadOnly', 'finance'] },
    });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'server.tool.tags.update',
        targetType: 'server',
        targetId: 'erp',
        changedFields: ['tools.tags'],
        detail: { toolName: 'erp-query', count: 2 },
      }),
    );
    expect(mockBroadcastToolListChanged).toHaveBeenCalledTimes(1);
    expect(mockSyncToolEmbedding).toHaveBeenCalledWith('erp', 'erp-query');
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: { tags: ['ReadOnly', 'finance'] },
      }),
    );
  });

  it('deletes default-only entry when clearing tags and preserves sibling config keys', async () => {
    toolsStore.erp = {
      'erp-query': { enabled: true, tags: ['readonly'] },
      'erp-erp-query': { enabled: true, description: 'Keep me', tags: ['billing'] },
    };

    const res1 = mockRes();
    await updateToolTags(makeReq('erp-query', { tags: [] }), res1);
    expect(toolsStore.erp).toEqual({
      'erp-erp-query': { enabled: true, description: 'Keep me', tags: ['billing'] },
    });
    expect(res1.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, data: { tags: [] } }),
    );

    const res2 = mockRes();
    await updateToolTags(makeReq('erp-erp-query', { tags: [] }), res2);
    expect(toolsStore.erp).toEqual({
      'erp-erp-query': { enabled: true, description: 'Keep me' },
    });
  });

  it('keeps an explicit enabled entry when clearing the last tag would expose a disabled bare fallback', async () => {
    toolsStore.erp = {
      'erp-query': { enabled: true, tags: ['sales'] },
      query: { enabled: false, tags: ['legacy'] },
    };

    const res = mockRes();
    await updateToolTags(makeReq('erp-query', { tags: [] }), res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, data: { tags: [] } }),
    );
    expect(toolsStore.erp).toEqual({
      'erp-query': { enabled: true },
      query: { enabled: false, tags: ['legacy'] },
    });

    const runtimeNames = mockLiveServer.tools.map((tool: { name: string }) => tool.name);
    const reloaded = await controllerServerDao.findById('erp');
    const reloadedConfig = findToolConfig(reloaded?.tools, 'erp', 'erp-query', runtimeNames);
    expect(reloadedConfig).toEqual({ enabled: true });
    expect(reloadedConfig?.enabled).not.toBe(false);
    expect(normalizeTagList(reloadedConfig?.tags)).toEqual([]);

    const runtimeConfig = findToolConfig(
      mockLiveServer.config.tools,
      'erp',
      'erp-query',
      runtimeNames,
    );
    expect(runtimeConfig).toEqual({ enabled: true });
    expect(normalizeTagList(runtimeConfig?.tags)).toEqual([]);
  });

  it('deletes default-only prefixed entry when sibling tool owns the unprefixed name in the full catalog', async () => {
    toolsStore.erp = {
      'erp-query': { enabled: false, tags: ['legacy'] },
      'erp-erp-query': { enabled: true, tags: ['billing'] },
    };

    const res = mockRes();
    await updateToolTags(makeReq('erp-erp-query', { tags: [] }), res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, data: { tags: [] } }),
    );
    expect(toolsStore.erp).toEqual({
      'erp-query': { enabled: false, tags: ['legacy'] },
    });

    const runtimeNames = mockLiveServer.tools.map((tool: { name: string }) => tool.name);
    const reloaded = await controllerServerDao.findById('erp');
    expect(findToolConfig(reloaded?.tools, 'erp', 'erp-erp-query', runtimeNames)).toBeUndefined();
    expect(findToolConfig(reloaded?.tools, 'erp', 'erp-query', runtimeNames)).toEqual({
      enabled: false,
      tags: ['legacy'],
    });
  });

  it('rejects non-array, non-string, over-limit tags and prototype keys with 400', async () => {
    for (const [toolName, body] of [
      ['__proto__', { tags: ['ok'] }],
      ['erp-query', {}],
      ['erp-query', { tags: 'readonly' }],
      ['erp-query', { tags: [42] }],
      ['erp-query', { tags: ['x'.repeat(65)] }],
    ] as const) {
      const res = mockRes();
      await updateToolTags(makeReq(toolName, body), res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockUpdateTools).not.toHaveBeenCalled();
    }
  });

  it('denies non-owner non-admin callers with 403', async () => {
    const res = mockRes();
    await updateToolTags(
      makeReq('erp-query', { tags: ['readonly'] }, { username: 'alice', isAdmin: false }),
      res,
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockUpdateTools).not.toHaveBeenCalled();
  });
});
