import { Request, Response } from 'express';
import {
  flushAfterCommitHooks,
  markTransactionAborted,
  runInDatabaseTransaction,
} from '../../src/db/transactionContext.js';

const mockServerDao = {
  findById: jest.fn(),
  findAll: jest.fn(),
  findAllPaginated: jest.fn(),
  findByOwnerPaginated: jest.fn(),
  findVisibleToUserPaginated: jest.fn(),
  exists: jest.fn(),
  rename: jest.fn(),
  updateTools: jest.fn(),
  updatePrompts: jest.fn(),
  updateResources: jest.fn(),
};

const mockSystemConfigDao = {
  get: jest.fn(),
  update: jest.fn(),
};

const mockUserDao = {
  findAll: jest.fn(),
  findByUsername: jest.fn(),
};

const mockGroupDao = {
  findByName: jest.fn(),
  findAll: jest.fn(),
  updateServerName: jest.fn(),
};

const mockUserConfigDao = {
  getAll: jest.fn(),
};

const mockOAuthClientDao = {
  findAll: jest.fn(),
};

const mockOAuthTokenDao = {
  findAll: jest.fn(),
};

const mockBearerKeyDao = {
  findAll: jest.fn(),
  updateServerName: jest.fn(),
};

const mockRemoveServerToolEmbeddings = jest.fn();
const mockSyncAllServerToolsEmbeddings = jest.fn();
const mockNotifyToolChanged = jest.fn();
const mockBroadcastToolListChanged = jest.fn();
const mockBroadcastPromptListChanged = jest.fn();
const mockBroadcastResourceListChanged = jest.fn();
const mockSyncToolEmbedding = jest.fn();
const mockGetServerByName = jest.fn();
const mockGetServerToolsForPrincipal = jest.fn();
const mockAddServer = jest.fn();
const mockAddOrUpdateServer = jest.fn();
const mockRemoveServer = jest.fn();
const mockCloseServer = jest.fn();
const mockToggleServerStatus = jest.fn();
const mockReconnectServer = jest.fn();
const mockUpdateServerInfoVisibility = jest.fn();
const mockUpdateServerInfoMetadata = jest.fn();
const mockUpdateServerInfoRoute = jest.fn();
const mockSyncServerMetadataEmbedding = jest.fn();
const mockGetServersInfo = jest.fn();
const mockGetCurrentUser = jest.fn();
const mockDisconnectUpstreamOAuth = jest.fn();
const mockSuspendForUpdate = jest.fn();
const mockDeleteCredentialBindings = jest.fn();
const mockCopyCredentialBindings = jest.fn();

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getCredentialBindingDao: jest.fn(() => ({ suspendForUpdate: mockSuspendForUpdate, delete: jest.fn().mockResolvedValue(undefined) })),
  getServerDao: jest.fn(() => mockServerDao),
  getUserDao: jest.fn(() => mockUserDao),
  getGroupDao: jest.fn(() => mockGroupDao),
  getSystemConfigDao: jest.fn(() => mockSystemConfigDao),
  getUserConfigDao: jest.fn(() => mockUserConfigDao),
  getOAuthClientDao: jest.fn(() => mockOAuthClientDao),
  getOAuthTokenDao: jest.fn(() => mockOAuthTokenDao),
  getBearerKeyDao: jest.fn(() => mockBearerKeyDao),
}));

jest.mock('../../src/services/mcpService.js', () => ({
  getServersInfo: mockGetServersInfo,
  getServerToolsForPrincipal: mockGetServerToolsForPrincipal,
  addServer: mockAddServer,
  addOrUpdateServer: mockAddOrUpdateServer,
  removeServer: mockRemoveServer,
  closeServer: jest.fn((...args: unknown[]) => mockCloseServer(...args)),
  getServerByName: jest.fn(() => mockGetServerByName()),
  notifyToolChanged: jest.fn(() => mockNotifyToolChanged()),
  broadcastToolListChanged: jest.fn(() => mockBroadcastToolListChanged()),
  broadcastPromptListChanged: jest.fn(() => mockBroadcastPromptListChanged()),
  broadcastResourceListChanged: jest.fn(() => mockBroadcastResourceListChanged()),
  syncToolEmbedding: jest.fn((...args: unknown[]) => mockSyncToolEmbedding(...args)),
  toggleServerStatus: mockToggleServerStatus,
  reconnectServer: mockReconnectServer,
  updateServerInfoVisibility: jest.fn((...args: unknown[]) =>
    mockUpdateServerInfoVisibility(...args),
  ),
  updateServerInfoMetadata: jest.fn((...args: unknown[]) => mockUpdateServerInfoMetadata(...args)),
  updateServerInfoRoute: jest.fn((...args: unknown[]) => mockUpdateServerInfoRoute(...args)),
  syncServerMetadataEmbedding: jest.fn((...args: unknown[]) =>
    mockSyncServerMetadataEmbedding(...args),
  ),
}));

jest.mock('../../src/services/vectorSearchService.js', () => ({
  syncAllServerToolsEmbeddings: jest.fn((...args: unknown[]) =>
    mockSyncAllServerToolsEmbeddings(...args),
  ),
  removeServerToolEmbeddings: jest.fn((...args: unknown[]) =>
    mockRemoveServerToolEmbeddings(...args),
  ),
}));

// Tool and prompt toggles are keyed by `<server><separator><item>`; pin the separator
jest.mock('../../src/config/index.js', () => ({
  ...(jest.requireActual('../../src/config/index.js') as object),
  getNameSeparator: jest.fn(() => '::'),
}));

jest.mock('../../src/services/userContextService.js', () => ({
  UserContextService: {
    getInstance: jest.fn(() => ({
      getCurrentUser: mockGetCurrentUser,
      runWithContext: (action: () => unknown) => action(),
    })),
  },
}));

jest.mock('../../src/services/credentialBindingService.js', () => ({
  ...(jest.requireActual('../../src/services/credentialBindingService.js') as object),
  deleteCredentialBindings: jest.fn((...args: unknown[]) => mockDeleteCredentialBindings(...args)),
  copyCredentialBindings: jest.fn((...args: unknown[]) => mockCopyCredentialBindings(...args)),
}));

jest.mock('../../src/services/upstreamOAuthDisconnectService.js', () => ({
  disconnectUpstreamOAuth: mockDisconnectUpstreamOAuth,
}));

const mockHasUsableSsoAdmin = jest.fn(async () => true);
jest.mock('../../src/services/ssoAdminGuard.js', () => ({
  LAST_SSO_ADMIN_MESSAGE: 'last sso admin',
  hasUsableSsoAdmin: (...args: unknown[]) => mockHasUsableSsoAdmin(...(args as [])),
  wouldRemoveLastUsableSsoAdmin: jest.fn(async () => false),
}));

const mockGetOrStartSharedOAuthAuthorization = jest.fn();
jest.mock('../../src/services/sharedOAuthFlowService.js', () => ({
  ...(jest.requireActual('../../src/services/sharedOAuthFlowService.js') as object),
  getOrStartSharedOAuthAuthorization: (...args: unknown[]) =>
    mockGetOrStartSharedOAuthAuthorization(...args),
}));

import {
  authorizeServerOAuth,
  batchCreateServers,
  createServer,
  disconnectServerOAuth,
  getAllSettings,
  getAllServers,
  getServerConfig,
  getServerShareCandidates,
  resetPromptDescription,
  resetResourceDescription,
  resetToolDescription,
  togglePrompt,
  toggleResource,
  toggleServer,
  batchToggleTools,
  updatePromptDescription,
  updateResourceDescription,
  updateServer,
  updateSystemConfig,
} from '../../src/controllers/serverController.js';
import appConfig from '../../src/config/index.js';
import { DEFAULT_CODE_MODE_CONFIG } from '../../src/services/codeMode/types.js';
import { projectSystemConfig } from '../../src/services/adminMcp/projections.js';
import { embeddingSyncScheduler } from '../../src/services/embeddingSyncScheduler.js';

describe('serverController - server share candidates', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockServerDao.findById.mockResolvedValue({
      name: 'team-server',
      owner: 'bob',
      visibility: 'group',
    });
    mockUserDao.findAll.mockResolvedValue([
      { username: 'charlie', password: 'secret', isAdmin: false },
      { username: 'bob', password: 'secret', isAdmin: false },
      { username: 'alice', password: 'secret', isAdmin: false, userGroups: ['readers', 'readers'] },
    ]);
  });

  it('returns sorted usernames to the server owner without passwords', async () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'team-server' },
      user: { username: 'bob', isAdmin: false },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await getServerShareCandidates(req, res);

    expect(status).not.toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      success: true,
      data: ['alice', 'charlie'],
      userGroups: ['readers'],
    });
  });

  it('treats an empty/missing owner as "admin" so admin is excluded from candidates', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'orphan-server',
      owner: '',
      visibility: 'group',
    });
    mockUserDao.findAll.mockResolvedValue([
      { username: 'charlie', password: 'secret', isAdmin: false },
      { username: 'admin', password: 'secret', isAdmin: true },
      { username: 'alice', password: 'secret', isAdmin: false },
    ]);

    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'orphan-server' },
      user: { username: 'admin', isAdmin: true },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await getServerShareCandidates(req, res);

    expect(status).not.toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      success: true,
      data: ['alice', 'charlie'],
      userGroups: [],
    });
  });

  it('rejects a shared user who does not own the server', async () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'team-server' },
      user: { username: 'alice', isAdmin: false },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await getServerShareCandidates(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(mockUserDao.findAll).not.toHaveBeenCalled();
  });
});

describe('serverController - stdio servers without arguments', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAddServer.mockResolvedValue({ success: true });
    mockAddOrUpdateServer.mockResolvedValue({ success: true });
    mockNotifyToolChanged.mockResolvedValue(undefined);
    mockServerDao.update = jest.fn().mockResolvedValue({
      name: 'no-args-server',
      type: 'stdio',
      command: '/usr/bin/some-tool',
      args: [],
      owner: 'admin',
      visibility: 'private',
    });
    mockServerDao.findById.mockResolvedValue({
      name: 'no-args-server',
      type: 'stdio',
      command: '/usr/bin/some-tool',
      args: [],
      owner: 'admin',
      visibility: 'private',
    });
  });

  const createResponse = () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    return { json, status, response: { json, status } as unknown as Response };
  };

  const adminUser = {
    username: 'admin',
    isAdmin: true,
  };

  it('creates a stdio server with an empty arguments array', async () => {
    const { json, status, response } = createResponse();
    const request = {
      body: {
        name: 'no-args-server',
        config: {
          type: 'stdio',
          command: '/usr/bin/some-tool',
          args: [],
        },
      },
      user: adminUser,
    } as unknown as Request;

    await createServer(request, response);

    expect(status).not.toHaveBeenCalledWith(400);
    expect(mockAddServer).toHaveBeenCalledWith(
      'no-args-server',
      expect.objectContaining({
        type: 'stdio',
        command: '/usr/bin/some-tool',
      }),
    );
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: 'Server added successfully',
    });
  });

  it('updates a stdio server with an empty arguments array', async () => {
    const { json, status, response } = createResponse();
    const request = {
      params: { name: 'no-args-server' },
      body: {
        config: {
          type: 'stdio',
          command: '/usr/bin/some-tool',
          args: [],
        },
      },
      user: adminUser,
    } as unknown as Request;

    await updateServer(request, response);

    expect(status).not.toHaveBeenCalledWith(400);
    // The payload is identical to the stored connection config (a no-op edit),
    // so it takes the fast path: persisted via DAO update, no runtime reload.
    expect(mockServerDao.update).toHaveBeenCalledWith(
      'no-args-server',
      expect.objectContaining({
        type: 'stdio',
        command: '/usr/bin/some-tool',
      }),
    );
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: 'Server updated successfully',
    });
  });

  it('imports a stdio server with an empty arguments array', async () => {
    const { json, status, response } = createResponse();
    const request = {
      body: {
        servers: [
          {
            name: 'no-args-server',
            config: {
              type: 'stdio',
              command: '/usr/bin/some-tool',
              args: [],
            },
          },
        ],
      },
      user: adminUser,
    } as unknown as Request;

    await batchCreateServers(request, response);

    expect(status).toHaveBeenCalledWith(200);
    expect(mockAddServer).toHaveBeenCalledWith(
      'no-args-server',
      expect.objectContaining({
        type: 'stdio',
        command: '/usr/bin/some-tool',
      }),
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          successCount: 1,
          failureCount: 0,
        }),
      }),
    );
  });
});

describe('serverController - server name charset validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAddServer.mockResolvedValue({ success: true });
  });

  const createResponse = () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    return { json, status, response: { json, status } as unknown as Response };
  };

  const adminUser = {
    username: 'admin',
    isAdmin: true,
  };

  const validConfig = {
    type: 'sse',
    url: 'http://localhost:3001/mcp',
  };

  it.each([0, -1, 1.5, NaN, Infinity, null, '1024'])(
    'rejects invalid buffer limits with HTTP 400 on create/update: %s',
    async (maxBufferSize) => {
      for (const handler of [createServer, updateServer]) {
        const { status, json, response } = createResponse();
        const request = {
          params: { name: 'big' },
          body: {
            name: 'big',
            config: { type: 'stdio', command: 'node', options: { maxBufferSize } },
          },
          user: adminUser,
        } as unknown as Request;
        await handler(request, response);
        expect(status).toHaveBeenCalledWith(400);
        expect(json).toHaveBeenCalledWith({
          success: false,
          message: 'options.maxBufferSize must be a positive safe integer in bytes',
        });
      }
      expect(mockAddServer).not.toHaveBeenCalled();
      expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    },
  );

  it('rejects an invalid batch buffer limit without rejecting valid siblings', async () => {
    const { json, status, response } = createResponse();
    await batchCreateServers(
      {
        body: {
          servers: [
            {
              name: 'valid',
              config: { type: 'stdio', command: 'node', options: { maxBufferSize: 16777216 } },
            },
            {
              name: 'invalid',
              config: { type: 'stdio', command: 'node', options: { maxBufferSize: 0 } },
            },
          ],
        },
        user: adminUser,
      } as unknown as Request,
      response,
    );
    expect(status).toHaveBeenCalledWith(207);
    expect(mockAddServer).toHaveBeenCalledTimes(1);
    expect(mockAddServer).toHaveBeenCalledWith(
      'valid',
      expect.objectContaining({ options: { maxBufferSize: 16777216 } }),
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ successCount: 1, failureCount: 1 }),
      }),
    );
  });

  it('rejects a server name containing spaces on create', async () => {
    const { json, status, response } = createResponse();
    const request = {
      body: { name: 'my server', config: validConfig },
      user: adminUser,
    } as unknown as Request;

    await createServer(request, response);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        message: expect.stringContaining('only contain letters'),
      }),
    );
    expect(mockAddServer).not.toHaveBeenCalled();
  });

  it('rejects a server name with non-ASCII (CJK) characters on create', async () => {
    const { json, status, response } = createResponse();
    const request = {
      body: { name: '我的伺服器', config: validConfig },
      user: adminUser,
    } as unknown as Request;

    await createServer(request, response);

    expect(status).toHaveBeenCalledWith(400);
    expect(mockAddServer).not.toHaveBeenCalled();
  });

  it('rejects a registry-style reverse-DNS name on create (path separator)', async () => {
    const { json, status, response } = createResponse();
    const request = {
      body: { name: 'io.github.user/weather', config: validConfig },
      user: adminUser,
    } as unknown as Request;

    await createServer(request, response);

    expect(status).toHaveBeenCalledWith(400);
    expect(mockAddServer).not.toHaveBeenCalled();
  });

  it('accepts a trimmed valid name on create', async () => {
    const { status, response } = createResponse();
    const request = {
      body: { name: '  weather-server  ', config: validConfig },
      user: adminUser,
    } as unknown as Request;

    await createServer(request, response);

    expect(status).not.toHaveBeenCalledWith(400);
    expect(mockAddServer).toHaveBeenCalledWith(
      'weather-server',
      expect.objectContaining({ type: 'sse' }),
    );
  });

  it('reports an invalid name as a failed item in batch import', async () => {
    const { json, status, response } = createResponse();
    const request = {
      body: {
        servers: [
          { name: 'ok-server', config: validConfig },
          { name: 'bad server', config: validConfig },
        ],
      },
      user: adminUser,
    } as unknown as Request;

    await batchCreateServers(request, response);

    expect(status).toHaveBeenCalledWith(207);
    expect(mockAddServer).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          successCount: 1,
          failureCount: 1,
          results: expect.arrayContaining([
            expect.objectContaining({
              name: 'bad server',
              success: false,
              message: expect.stringContaining('only contain letters'),
            }),
          ]),
        }),
      }),
    );
  });

  it('creates routes after their members and keeps the request order in the results', async () => {
    const { json, response } = createResponse();
    const stored: any[] = [];
    mockServerDao.findAll.mockImplementation(async () => [...stored]);
    mockAddServer.mockImplementation(async (name: string, config: object) => {
      stored.push({ name, ...config });
      return { success: true };
    });
    const route = (members: object) => ({ type: 'route', route: { primary: 'eu', members } });

    await batchCreateServers(
      {
        body: {
          servers: [
            { name: 'search', config: route({ eu: 'eu', us: 'us' }) },
            null,
            { name: 'broken', config: route({ eu: 'eu', asia: 'missing' }) },
            { name: 'eu', config: validConfig },
            { name: 'us', config: validConfig },
          ],
        },
        user: adminUser,
      } as unknown as Request,
      response,
    );

    expect(mockAddServer.mock.calls.map(([name]) => name)).toEqual(['eu', 'us', 'search']);
    expect(json.mock.calls[0][0].data).toMatchObject({
      successCount: 3,
      failureCount: 2,
      results: [
        { name: 'search', success: true },
        { name: 'unknown', success: false },
        { name: 'broken', success: false, message: expect.stringContaining("'missing'") },
        { name: 'eu', success: true },
        { name: 'us', success: true },
      ],
    });
  });

  it('reports a non-object entry as a failed item in batch import', async () => {
    const { json, status, response } = createResponse();
    const request = {
      body: { servers: [{ name: 'ok-server', config: validConfig }, null, 'name'] },
      user: adminUser,
    } as unknown as Request;

    await batchCreateServers(request, response);

    expect(status).toHaveBeenCalledWith(207);
    expect(mockAddServer).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          successCount: 1,
          failureCount: 2,
          results: [
            { name: 'ok-server', success: true },
            { name: 'unknown', success: false, message: 'Server entry must be an object' },
            { name: 'unknown', success: false, message: 'Server entry must be an object' },
          ],
        }),
      }),
    );
  });

  it('rejects an invalid newName when renaming', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'old-server',
      type: 'sse',
      url: 'http://localhost:3001/mcp',
      owner: 'admin',
      visibility: 'private',
    });

    const { json, status, response } = createResponse();
    const request = {
      params: { name: 'old-server' },
      body: {
        config: { type: 'sse', url: 'http://localhost:3001/mcp' },
        newName: 'new server',
      },
      user: adminUser,
    } as unknown as Request;

    await updateServer(request, response);

    expect(status).toHaveBeenCalledWith(400);
    expect(mockServerDao.rename).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        message: expect.stringContaining('only contain letters'),
      }),
    );
  });
});

describe('serverController - getAllSettings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockServerDao.findAll.mockResolvedValue([]);
    mockUserDao.findAll.mockResolvedValue([]);
    mockGroupDao.findAll.mockResolvedValue([]);
    mockSystemConfigDao.get.mockResolvedValue({
      install: {
        baseUrl: 'https://hub.example.com',
      },
    });
    mockUserConfigDao.getAll.mockResolvedValue([]);
    mockOAuthClientDao.findAll.mockResolvedValue([]);
    mockOAuthTokenDao.findAll.mockResolvedValue([]);
    mockBearerKeyDao.findAll.mockResolvedValue([
      {
        id: 'alice-key',
        name: 'alice',
        tokenHash: 'deadbeef',
        tokenPrefix: 'mcphub_a',
        enabled: true,
        kind: 'user',
        owner: 'alice',
        accessType: 'all',
      },
      {
        id: 'bob-key',
        name: 'bob',
        tokenHash: 'deadbeef',
        tokenPrefix: 'mcphub_a',
        enabled: true,
        kind: 'user',
        owner: 'bob',
        accessType: 'all',
      },
      {
        id: 'system-key',
        name: 'system',
        tokenHash: 'deadbeef',
        tokenPrefix: 'mcphub_a',
        enabled: true,
        kind: 'system',
        accessType: 'all',
      },
    ]);
  });

  it('returns only the current user keys to non-admin users', async () => {
    const req = {
      user: {
        username: 'alice',
        isAdmin: false,
      },
    } as unknown as Request;
    const res = {
      json: jest.fn(),
      status: jest.fn().mockReturnThis(),
    } as unknown as Response;

    await getAllSettings(req, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        mcpServers: {},
        systemConfig: {
          install: {
            baseUrl: 'https://hub.example.com',
            marketplaceOAuth: false,
            baseUrlConfigured: true,
            allowUserSkillImport: false,
          },
        },
        bearerKeys: [
          expect.objectContaining({
            id: 'alice-key',
            kind: 'user',
            owner: 'alice',
            token: 'mcphub_a...',
          }),
        ],
      },
    });
  });

  it('never returns password hashes, OAuth secrets or per-user configs to admins (#1769)', async () => {
    mockUserDao.findAll.mockResolvedValue([
      {
        username: 'admin',
        password: '$2b$10$hashed',
        isAdmin: true,
      },
    ]);
    mockOAuthClientDao.findAll.mockResolvedValue([
      { clientId: 'c1', clientSecret: 'super-secret', name: 'client', redirectUris: [], grants: [] },
    ]);
    mockOAuthTokenDao.findAll.mockResolvedValue([
      { accessToken: 'access-1', refreshToken: 'refresh-1', clientId: 'c1', username: 'admin' },
    ]);
    mockUserConfigDao.getAll.mockResolvedValue({ alice: { routing: { model: 'x' } } });

    const req = { user: { username: 'admin', isAdmin: true } } as unknown as Request;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;

    await getAllSettings(req, res);

    const payload = (res.json as jest.Mock).mock.calls[0][0].data;
    expect(payload.users).toEqual([{ username: 'admin', isAdmin: true }]);
    expect(JSON.stringify(payload)).not.toContain('$2b$10$hashed');
    expect(JSON.stringify(payload)).not.toContain('super-secret');
    expect(JSON.stringify(payload)).not.toContain('access-1');
    expect(payload).not.toHaveProperty('oauthClients');
    expect(payload).not.toHaveProperty('oauthTokens');
    expect(payload).not.toHaveProperty('userConfigs');
  });

  describe('install base URL when none is configured', () => {
    const originalPort = process.env.PORT;
    const originalHost = process.env.MCPHUB_HOST;
    const originalInstallBaseUrl = process.env.INSTALL_BASE_URL;

    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    };

    beforeEach(() => {
      mockSystemConfigDao.get.mockResolvedValue({});
      delete process.env.INSTALL_BASE_URL;
    });

    afterEach(() => {
      restore('PORT', originalPort);
      restore('MCPHUB_HOST', originalHost);
      restore('INSTALL_BASE_URL', originalInstallBaseUrl);
    });

    const installFor = async (req: Partial<Request>) => {
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;
      await getAllSettings(
        { user: { username: 'admin', isAdmin: true }, ...req } as unknown as Request,
        res,
      );
      return (res.json as jest.Mock).mock.calls[0][0].data.systemConfig.install;
    };
    const baseUrlFor = async (req: Partial<Request>): Promise<string | undefined> =>
      (await installFor(req)).baseUrl;

    it('uses the origin the client reached', async () => {
      const req: Partial<Request> = {
        protocol: 'http',
        get: jest.fn((name: string) =>
          name.toLowerCase() === 'host' ? '192.168.1.10:3300' : undefined,
        ) as unknown as Request['get'],
      };
      expect(await installFor(req)).toEqual({
        baseUrl: 'http://192.168.1.10:3300',
        baseUrlConfigured: false,
      });
    });

    it('keeps the scheme of the request and appends BASE_PATH', async () => {
      const originalBasePath = appConfig.basePath;
      appConfig.basePath = '/hub';
      try {
        const req: Partial<Request> = {
          protocol: 'https',
          get: jest.fn((name: string) =>
            name.toLowerCase() === 'host' ? 'hub.example.com' : undefined,
          ) as unknown as Request['get'],
        };
        expect(await baseUrlFor(req)).toBe('https://hub.example.com/hub');
      } finally {
        appConfig.basePath = originalBasePath;
      }
    });

    it('falls back to PORT and MCPHUB_HOST without a Host header', async () => {
      process.env.PORT = '3300';
      process.env.MCPHUB_HOST = '127.0.0.1';
      expect(await baseUrlFor({})).toBe('http://127.0.0.1:3300');
    });

    it('still prefers INSTALL_BASE_URL', async () => {
      process.env.INSTALL_BASE_URL = 'https://hub.example.com';
      expect(await installFor({})).toEqual({
        baseUrl: 'https://hub.example.com',
        baseUrlConfigured: true,
      });
    });
  });

  describe('smart routing dashboard reflects SMART_ROUTING_ENABLED', () => {
    const originalEnv = process.env.SMART_ROUTING_ENABLED;
    const originalLegacyEnv = process.env.ENABLE_SMART_ROUTING;

    afterEach(() => {
      if (originalEnv === undefined) {
        delete process.env.SMART_ROUTING_ENABLED;
      } else {
        process.env.SMART_ROUTING_ENABLED = originalEnv;
      }
      if (originalLegacyEnv === undefined) {
        delete process.env.ENABLE_SMART_ROUTING;
      } else {
        process.env.ENABLE_SMART_ROUTING = originalLegacyEnv;
      }
    });

    const adminReq = { user: { username: 'admin', isAdmin: true } } as unknown as Request;

    it('shows smart routing as enabled when only the env var (no DB setting) turns it on', async () => {
      // Regression: an env-only deployment (our own Docker quick start) never
      // writes systemConfig.smartRouting to the DB, yet the runtime
      // (getSmartRoutingConfig) honors SMART_ROUTING_ENABLED and smart routing
      // works end-to-end. The dashboard read this same DAO result directly and
      // hardcoded `enabled: false` whenever no DB row existed, showing
      // "Inactive" for a feature that was actually live.
      process.env.SMART_ROUTING_ENABLED = 'true';
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;

      await getAllSettings(adminReq, res);

      const payload = (res.json as jest.Mock).mock.calls[0][0];
      expect(payload.data.systemConfig.smartRouting.enabled).toBe(true);
    });

    it('shows smart routing as enabled when the env var overrides an explicit DB false', async () => {
      // Same precedence bug, other direction: a stale/default `enabled: false`
      // row in the DB must not shadow the env var either — getSmartRoutingConfig
      // always lets the env var win.
      mockSystemConfigDao.get.mockResolvedValueOnce({
        install: { baseUrl: 'https://hub.example.com' },
        smartRouting: { enabled: false, dbUrl: '' },
      });
      process.env.SMART_ROUTING_ENABLED = 'true';
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;

      await getAllSettings(adminReq, res);

      const payload = (res.json as jest.Mock).mock.calls[0][0];
      expect(payload.data.systemConfig.smartRouting.enabled).toBe(true);
    });

    it('still reports disabled when neither the env var nor the DB enable it', async () => {
      delete process.env.SMART_ROUTING_ENABLED;
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;

      await getAllSettings(adminReq, res);

      const payload = (res.json as jest.Mock).mock.calls[0][0];
      expect(payload.data.systemConfig.smartRouting.enabled).toBe(false);
    });

    it('falls through an empty legacy env var to the DB value, matching getConfigValue', async () => {
      // getConfigValue treats "" as unset and moves on to the next candidate.
      // With the primary var unset, `A || B` resolves to the legacy var's own
      // value — so ENABLE_SMART_ROUTING="" alone must NOT be parsed as
      // "false" and silently flip a DB-persisted `true`.
      mockSystemConfigDao.get.mockResolvedValueOnce({
        install: { baseUrl: 'https://hub.example.com' },
        smartRouting: { enabled: true, dbUrl: '' },
      });
      delete process.env.SMART_ROUTING_ENABLED;
      process.env.ENABLE_SMART_ROUTING = '';
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;

      await getAllSettings(adminReq, res);

      const payload = (res.json as jest.Mock).mock.calls[0][0];
      expect(payload.data.systemConfig.smartRouting.enabled).toBe(true);
    });
  });

  it('returns the hybrid search default, stored value and response-only env override', async () => {
    const originalEnv = process.env;
    process.env = { ...originalEnv };
    delete process.env.SMART_ROUTING_HYBRID_SEARCH_ENABLED;
    const read = async () => {
      const req = { user: { username: 'admin', isAdmin: true } } as unknown as Request;
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
      await getAllSettings(req, res as unknown as Response);
      return res.json.mock.calls[0][0].data.systemConfig;
    };
    try {
      expect((await read()).smartRouting.hybridSearchEnabled).toBe(false);
      const stored = { smartRouting: { hybridSearchEnabled: true } };
      mockSystemConfigDao.get.mockResolvedValue(stored);
      expect((await read()).smartRouting.hybridSearchEnabled).toBe(true);
      process.env.SMART_ROUTING_HYBRID_SEARCH_ENABLED = 'false';
      const config = await read();
      expect(config.smartRouting.hybridSearchEnabled).toBe(false);
      expect(config.smartRouting.envOverriddenFields).toContainEqual({
        field: 'hybridSearchEnabled',
        envVar: 'SMART_ROUTING_HYBRID_SEARCH_ENABLED',
      });
      expect(stored.smartRouting.hybridSearchEnabled).toBe(true);
      expect(projectSystemConfig(config)).toMatchObject({
        smartRouting: { hybridSearchEnabled: false },
      });
    } finally {
      process.env = originalEnv;
    }
  });

  describe('smart routing env override reporting (issue #642)', () => {
    const adminReq = { user: { username: 'admin', isAdmin: true } } as unknown as Request;
    const originalOpenaiKey = process.env.OPENAI_API_KEY;

    afterEach(() => {
      if (originalOpenaiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenaiKey;
      }
    });

    it('tells the dashboard which env var is shadowing a saved key', async () => {
      process.env.OPENAI_API_KEY = 'sk-stale-from-env';
      mockSystemConfigDao.get.mockResolvedValue({
        install: { baseUrl: 'https://hub.example.com' },
        smartRouting: { llmProviderApiKey: 'sk-fresh-from-dashboard' },
      });
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;

      await getAllSettings(adminReq, res);

      const payload = (res.json as jest.Mock).mock.calls[0][0];
      // The saved key is still returned so the form can show it...
      expect(payload.data.systemConfig.smartRouting.llmProviderApiKey).toBe(
        'sk-fresh-from-dashboard',
      );
      // ...but the dashboard now knows it is not the key the runtime actually uses.
      expect(payload.data.systemConfig.smartRouting.envOverriddenFields).toEqual([
        { field: 'llmProviderApiKey', envVar: 'OPENAI_API_KEY' },
      ]);
    });

    it('reports nothing when no env var is involved', async () => {
      delete process.env.OPENAI_API_KEY;
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;

      await getAllSettings(adminReq, res);

      const payload = (res.json as jest.Mock).mock.calls[0][0];
      expect(payload.data.systemConfig.smartRouting.envOverriddenFields).toEqual([]);
    });

    it('keeps the metadata out of the persisted system config', async () => {
      // The file-backed DAO returns its cached settings object by reference, so a
      // field attached to systemConfig.smartRouting directly would be serialised
      // into mcp_settings.json by the next save.
      process.env.OPENAI_API_KEY = 'sk-stale-from-env';
      const persisted: { install: { baseUrl: string }; smartRouting: Record<string, any> } = {
        install: { baseUrl: 'https://hub.example.com' },
        smartRouting: { llmProviderApiKey: 'sk-fresh-from-dashboard' },
      };
      mockSystemConfigDao.get.mockResolvedValue(persisted);
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;

      await getAllSettings(adminReq, res);

      expect(persisted.smartRouting.envOverriddenFields).toBeUndefined();
    });
    it('shows the effective Google Cloud provider and model without changing stored settings', async () => {
      const oldProvider = process.env.SMART_ROUTING_EMBEDDING_PROVIDER;
      const oldModel = process.env.EMBEDDING_MODEL;
      process.env.SMART_ROUTING_EMBEDDING_PROVIDER = 'google_gemini';
      process.env.EMBEDDING_MODEL = 'gemini-embedding-001';
      const persisted = {
        smartRouting: { embeddingProvider: 'openai', embeddingModel: 'old-model' },
      };
      mockSystemConfigDao.get.mockResolvedValue(persisted);
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;
      try {
        await getAllSettings(adminReq, res);
        expect((res.json as jest.Mock).mock.calls[0][0].data.systemConfig.smartRouting).toEqual(
          expect.objectContaining({
            embeddingProvider: 'google_gemini',
            embeddingModel: 'gemini-embedding-001',
          }),
        );
        expect(persisted.smartRouting).toEqual(
          expect.objectContaining({ embeddingProvider: 'openai', embeddingModel: 'old-model' }),
        );
      } finally {
        if (oldProvider === undefined) delete process.env.SMART_ROUTING_EMBEDDING_PROVIDER;
        else process.env.SMART_ROUTING_EMBEDDING_PROVIDER = oldProvider;
        if (oldModel === undefined) delete process.env.EMBEDDING_MODEL;
        else process.env.EMBEDDING_MODEL = oldModel;
      }
    });
  });
});

describe('serverController - updateSystemConfig', () => {
  let mockRequest: Partial<Request>;
  let mockResponse: Partial<Response>;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnThis();

    mockRequest = {
      body: {
        routing: {
          bearerAuthHeaderName: 'X-MCP-Authorization',
          jsonBodyLimit: '2mb',
        },
      },
      user: {
        username: 'admin',
        isAdmin: true,
      },
    };

    mockResponse = {
      json: mockJson,
      status: mockStatus,
    };

    mockSystemConfigDao.get.mockResolvedValue({
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        bearerAuthKey: '',
        bearerAuthHeaderName: 'Authorization',
        jsonBodyLimit: '1mb',
        skipAuth: false,
      },
    });
    mockSystemConfigDao.update.mockResolvedValue(true);
  });

  it('validates and persists a standalone group/server conflict policy', async () => {
    mockRequest.body = { routing: { groupServerNameConflict: 'prefer-server' } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    for (const groupServerNameConflict of ['prefer-group', 'deny']) {
      mockRequest.body = { routing: { groupServerNameConflict } };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockSystemConfigDao.update).toHaveBeenLastCalledWith(
        expect.objectContaining({
          routing: expect.objectContaining({ groupServerNameConflict, enableGroupNameRoute: true }),
        }),
      );
    }
  });

  it('merges adminMcp settings', async () => {
    mockSystemConfigDao.get.mockResolvedValue({ adminMcp: { enabled: false, readOnly: true } });
    mockRequest.body = { adminMcp: { enabled: true } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).not.toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({ adminMcp: { enabled: true, readOnly: true } }),
    );
  });

  it('accepts a Code Mode wall-clock timeout up to 300000ms and persists every limit', async () => {
    mockSystemConfigDao.get.mockResolvedValue({ smartRouting: { enabled: false } });
    mockRequest.body = { smartRouting: { codeMode: { timeoutMs: 300000 } } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).not.toHaveBeenCalledWith(400);
    // The saved object is normalized, so untouched limits are stored at the current
    // defaults and stay pinned there if a later release changes them.
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        smartRouting: expect.objectContaining({
          codeMode: { ...DEFAULT_CODE_MODE_CONFIG, timeoutMs: 300000 },
        }),
      }),
    );
  });

  it('rejects a Code Mode wall-clock timeout above 300000ms', async () => {
    mockSystemConfigDao.get.mockResolvedValue({ smartRouting: { enabled: false } });
    mockRequest.body = { smartRouting: { codeMode: { timeoutMs: 300001 } } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(400);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'smartRouting.codeMode.timeoutMs must be an integer between 500 and 300000',
      }),
    );
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
  });

  it.each([
    [{ enabled: 'yes' }, 'adminMcp.enabled must be a boolean'],
    [{ readOnly: 1 }, 'adminMcp.readOnly must be a boolean'],
    [[true], 'adminMcp must be an object'],
  ])('rejects invalid adminMcp %j', async (adminMcp, message) => {
    mockRequest.body = { adminMcp };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(400);
    expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({ message }));
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
  });

  it('rejects clearing the project in a partial update while Google Cloud routing is enabled', async () => {
    const config = {
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'google_gemini',
      googleCloudProject: 'project',
      googleCloudLocation: 'us-central1',
      embeddingModel: 'gemini-embedding-001',
    };
    mockSystemConfigDao.get.mockResolvedValue({ smartRouting: config });
    mockRequest.body = { smartRouting: { googleCloudProject: '' } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    expect(config.googleCloudProject).toBe('project');
  });

  it.each([
    ['enabled', 'false', 'boolean'],
    ['enabled', null, 'boolean'],
    ['enabled', 0, 'boolean'],
    ['embeddingProvider', null, 'string'],
    ['embeddingProvider', false, 'string'],
    ['googleCloudProject', null, 'string'],
    ['googleCloudLocation', 42, 'string'],
    ['embeddingModel', false, 'string'],
  ])('rejects invalid smartRouting.%s before applying any changes', async (field, value, type) => {
    const config = {
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'google_gemini',
      googleCloudProject: 'project',
      googleCloudLocation: 'us-central1',
      embeddingModel: 'gemini-embedding-001',
    };
    mockSystemConfigDao.get.mockResolvedValue({ smartRouting: config });
    mockRequest.body = { smartRouting: { googleCloudProject: '', [field]: value } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(400);
    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({ message: `smartRouting.${field} must be a ${type}` }),
    );
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    expect(config.enabled).toBe(true);
    expect(config.googleCloudProject).toBe('project');
  });

  it('rejects clearing project while the environment keeps routing enabled', async () => {
    const previous = process.env.SMART_ROUTING_ENABLED;
    process.env.SMART_ROUTING_ENABLED = 'true';
    const config = {
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'google_gemini',
      googleCloudProject: 'project',
      googleCloudLocation: 'us-central1',
      embeddingModel: 'gemini-embedding-001',
    };
    mockSystemConfigDao.get.mockResolvedValue({ smartRouting: config });
    mockRequest.body = { smartRouting: { enabled: false, googleCloudProject: '' } };
    try {
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
      expect(config.googleCloudProject).toBe('project');
    } finally {
      if (previous === undefined) delete process.env.SMART_ROUTING_ENABLED;
      else process.env.SMART_ROUTING_ENABLED = previous;
    }
  });

  it('allows clearing the stored project if an environment override still provides one', async () => {
    const previous = process.env.GOOGLE_CLOUD_PROJECT;
    process.env.GOOGLE_CLOUD_PROJECT = 'environment-project';
    mockSystemConfigDao.get.mockResolvedValue({
      smartRouting: {
        enabled: true,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'google_gemini',
        googleCloudProject: 'stored-project',
        googleCloudLocation: 'us-central1',
        embeddingModel: 'gemini-embedding-001',
      },
    });
    mockRequest.body = { smartRouting: { googleCloudProject: '' } };
    try {
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockStatus).not.toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
        expect.objectContaining({ smartRouting: expect.objectContaining({ googleCloudProject: '' }) }),
      );
    } finally {
      if (previous === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
      else process.env.GOOGLE_CLOUD_PROJECT = previous;
    }
  });

  it('allows clearing the stored project when Google Cloud routing is disabled', async () => {
    mockSystemConfigDao.get.mockResolvedValue({
      smartRouting: {
        enabled: false,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'google_gemini',
        googleCloudProject: 'stored-project',
        googleCloudLocation: 'us-central1',
        embeddingModel: 'gemini-embedding-001',
      },
    });
    mockRequest.body = { smartRouting: { googleCloudProject: '' } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).not.toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({ smartRouting: expect.objectContaining({ googleCloudProject: '' }) }),
    );
  });

  it('allows disabling routing and clearing the project in the same update', async () => {
    mockSystemConfigDao.get.mockResolvedValue({
      smartRouting: {
        enabled: true,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'google_gemini',
        googleCloudProject: 'project',
        googleCloudLocation: 'us-central1',
        embeddingModel: 'gemini-embedding-001',
      },
    });
    mockRequest.body = { smartRouting: { enabled: false, googleCloudProject: '' } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).not.toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        smartRouting: expect.objectContaining({ enabled: false, googleCloudProject: '' }),
      }),
    );
  });

  it(
    'stores google_gemini as the Google Cloud provider',
    async () => {
      mockRequest.body = { smartRouting: { embeddingProvider: 'google_gemini' } };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
        expect.objectContaining({
          smartRouting: expect.objectContaining({ embeddingProvider: 'google_gemini' }),
        }),
      );
    },
  );

  it('validates the azure environment alias using Azure settings', async () => {
    const previous = process.env.SMART_ROUTING_EMBEDDING_PROVIDER;
    process.env.SMART_ROUTING_EMBEDDING_PROVIDER = 'azure';
    mockSystemConfigDao.get.mockResolvedValue({
      smartRouting: {
        enabled: false,
        dbUrl: 'postgres://localhost/test',
        azureOpenaiEndpoint: 'https://example.openai.azure.com',
        azureOpenaiApiKey: 'test-key',
        azureOpenaiApiVersion: '2024-02-15-preview',
        azureOpenaiEmbeddingDeployment: 'embeddings',
      },
    });
    mockRequest.body = { smartRouting: { enabled: true } };
    try {
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockStatus).not.toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.SMART_ROUTING_EMBEDDING_PROVIDER;
      else process.env.SMART_ROUTING_EMBEDDING_PROVIDER = previous;
    }
  });

  it('updates remembered OAuth consent settings without unrelated config fields', async () => {
    mockRequest.body = {
      oauthServer: { alwaysShowApprovalScreen: false, approvalLifetime: 86400 },
    };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        oauthServer: expect.objectContaining({
          alwaysShowApprovalScreen: false,
          approvalLifetime: 86400,
        }),
      }),
    );
  });

  it('never stores JWT bearer issuers from the dashboard API', async () => {
    // A trusted issuer can assert any user in its domains, so the list is read
    // only from the settings file or environment, never written through the API.
    mockRequest.body = {
      oauthServer: {
        enabled: true,
        jwtBearer: {
          enabled: true,
          issuers: [{ issuer: 'https://attacker.example.com', allowedClientIds: ['x'] }],
        },
      },
    };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    const saved = mockSystemConfigDao.update.mock.calls.at(-1)?.[0];
    expect(saved?.oauthServer?.enabled).toBe(true);
    expect(saved?.oauthServer?.jwtBearer).toBeUndefined();
  });

  it.each([0, -1, 1.5, Infinity, 31536001, '86400', null])(
    'rejects invalid OAuth approval lifetimes (%s)',
    async (approvalLifetime) => {
      mockRequest.body = { oauthServer: { alwaysShowApprovalScreen: false, approvalLifetime } };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['  Team MCP  ', 'Team MCP'],
    ['   ', ''],
    ['x'.repeat(100), 'x'.repeat(100)],
  ])('saves a trimmed dashboard name and allows resetting it', async (dashboardName, expected) => {
    mockRequest.body = { dashboardName };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        dashboardName: expected,
        routing: expect.any(Object),
      }),
    );
  });

  it.each([null, 42, {}, 'x'.repeat(101)])(
    'rejects invalid dashboard names (%s)',
    async (dashboardName) => {
      mockRequest.body = { dashboardName, nameSeparator: '_' };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])('saves tool-name compatibility=%s', async (normalizeToolNames) => {
    mockRequest.body = { normalizeToolNames };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(expect.objectContaining({ normalizeToolNames }));
  });

  it.each([null, 'true', 1, {}])('rejects invalid tool-name compatibility=%s', async (normalizeToolNames) => {
    mockRequest.body = { normalizeToolNames, nameSeparator: '-' };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
  });

  it.each([
    ['without an install section', { routing: {} }],
    ['without any stored system config', null],
  ])('stores an unset base URL when it creates the install section (%s)', async (_label, stored) => {
    mockSystemConfigDao.get.mockResolvedValue(stored);
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({ install: expect.objectContaining({ baseUrl: '' }) }),
    );
  });

  it('does not let non-admin users rename the dashboard', async () => {
    mockRequest.user = { username: 'user', isAdmin: false } as never;
    mockRequest.body = { dashboardName: 'Team' };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(403);
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
  });

  it('saves the binary payload limit and excluded servers for tool result compression', async () => {
    mockRequest.body = {
      toolResultCompression: {
        binaryPayloadMaxTokens: 40000.7,
        excludedServers: [' files-server ', 'files-server', '', 'immich'],
      },
    };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        toolResultCompression: expect.objectContaining({
          binaryPayloadMaxTokens: 40000,
          excludedServers: ['files-server', 'immich'],
        }),
      }),
    );
  });

  it('saves and clears operator policies without losing unrelated configuration', async () => {
    for (const toolPolicies of [[{ id: 'read', effect: 'allow', keyId: 'key', tool: 'read' }], []]) {
      mockRequest.body = { toolPolicies };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockSystemConfigDao.update).toHaveBeenLastCalledWith(expect.objectContaining({ toolPolicies, routing: expect.any(Object) }));
    }
  });

  it('rejects invalid policies before persisting any configuration', async () => {
    mockRequest.body = { toolPolicies: [{ id: 'typo', effect: 'allow', server: 'wrong-selector' }] };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
  });

  it('saves and clears an admin CIDR allowlist', async () => {
    for (const allowedCidrs of [['192.168.1.0/24', 'fd00::/64'], []]) {
      mockRequest.body = { network: { allowedCidrs } };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockSystemConfigDao.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ network: { allowedCidrs } }),
      );
    }
  });

  it('saves scoped Fake-IP rules', async () => {
    const fakeIpExceptions = [{ serverId: 'trusted', hostname: 'mcp.example.com' }];
    mockRequest.body = { network: { fakeIpExceptions } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockSystemConfigDao.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ network: expect.objectContaining({ fakeIpExceptions }) }),
    );
  });

  it('preserves scoped rules when the dashboard updates CIDRs', async () => {
    const fakeIpExceptions = [{ serverId: 'trusted', hostname: 'mcp.example.com' }];
    mockSystemConfigDao.get.mockResolvedValue({ network: { fakeIpExceptions } });
    mockRequest.body = { network: { allowedCidrs: [] } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockSystemConfigDao.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ network: { fakeIpExceptions, allowedCidrs: [] } }),
    );
  });

  it.each([null, [{}], [{ serverId: 'trusted', hostname: '*' }]])(
    'rejects invalid Fake-IP rules %s',
    async (fakeIpExceptions) => {
      mockRequest.body = { network: { fakeIpExceptions } };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    },
  );

  it.each([null, {}, { allowedCidrs: '192.168.1.0/24' }, { allowedCidrs: ['192.168.1.0/33'] }])(
    'rejects invalid network configuration %s without saving',
    async (network) => {
      mockRequest.body = { network, routing: { skipAuth: true } };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    },
  );

  it('rejects system configuration updates from non-admin users', async () => {
    mockRequest.user = {
      username: 'regular-user',
      isAdmin: false,
    };
    mockRequest.body = {
      routing: {
        skipAuth: true,
      },
    };

    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockStatus).toHaveBeenCalledWith(403);
    expect(mockJson).toHaveBeenCalledWith({
      success: false,
      message: 'Admin privileges required',
    });
    expect(mockSystemConfigDao.get).not.toHaveBeenCalled();
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
  });

  it('persists bearer auth header name and JSON body limit routing settings', async () => {
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        routing: expect.objectContaining({
          bearerAuthHeaderName: 'X-MCP-Authorization',
          jsonBodyLimit: '2mb',
        }),
      }),
    );

    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          routing: expect.objectContaining({
            bearerAuthHeaderName: 'X-MCP-Authorization',
            jsonBodyLimit: '2mb',
          }),
        }),
      }),
    );
  });

  it.each([true, false])('persists the Authorization passthrough opt-in: %s', async (enabled) => {
    mockRequest.body = { routing: { allowAuthorizationPassthrough: enabled } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        routing: expect.objectContaining({ allowAuthorizationPassthrough: enabled }),
      }),
    );
  });

  it('rejects non-boolean Authorization passthrough settings', async () => {
    mockRequest.body = { routing: { allowAuthorizationPassthrough: 'true' } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
  });

  it('rejects non-admin Authorization passthrough opt-in', async () => {
    mockRequest.user = { username: 'regular-user', isAdmin: false };
    mockRequest.body = { routing: { allowAuthorizationPassthrough: true } };
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockStatus).toHaveBeenCalledWith(403);
    expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
  });

  it('persists a positive embedding dimension setting', async () => {
    mockRequest.body = {
      smartRouting: {
        embeddingDimensions: 768,
      },
    };
    mockSystemConfigDao.get.mockResolvedValue({
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        bearerAuthKey: '',
        bearerAuthHeaderName: 'Authorization',
        jsonBodyLimit: '1mb',
        skipAuth: false,
      },
      smartRouting: {
        enabled: false,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'openai',
        llmProviderBaseUrl: 'https://api.openai.com/v1',
        llmProviderApiKey: 'sk-test',
        embeddingModel: 'text-embedding-3-small',
      },
    });

    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        smartRouting: expect.objectContaining({
          embeddingDimensions: 768,
        }),
      }),
    );
  });

  it('persists the embedding dimensions API passthrough flag', async () => {
    mockRequest.body = {
      smartRouting: {
        embeddingDimensionsApiPassthrough: true,
      },
    };
    mockSystemConfigDao.get.mockResolvedValue({
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        bearerAuthKey: '',
        bearerAuthHeaderName: 'Authorization',
        jsonBodyLimit: '1mb',
        skipAuth: false,
      },
      smartRouting: {
        enabled: false,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'openai',
        llmProviderBaseUrl: 'https://api.openai.com/v1',
        llmProviderApiKey: 'sk-test',
        embeddingModel: 'text-embedding-3-small',
      },
    });

    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        smartRouting: expect.objectContaining({
          embeddingDimensionsApiPassthrough: true,
        }),
      }),
    );
  });

  it('persists the server description mode alongside other smart routing fields', async () => {
    mockRequest.body = {
      smartRouting: { progressiveDisclosure: true, serverDescriptionMode: 'full' },
    };

    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        smartRouting: expect.objectContaining({
          progressiveDisclosure: true,
          serverDescriptionMode: 'full',
        }),
      }),
    );
  });

  it.each([
    [' FULL ', 'full'],
    ['names', 'names'],
    ['verbose', 'names'],
  ])(
    'normalizes server description mode %p to %p like the env var reader',
    async (input, expected) => {
      mockRequest.body = { smartRouting: { serverDescriptionMode: input } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
        expect.objectContaining({
          smartRouting: expect.objectContaining({ serverDescriptionMode: expected }),
        }),
      );
    },
  );

  it('persists the Azure embedding model name and re-syncs embeddings when it changes', async () => {
    mockSyncAllServerToolsEmbeddings.mockResolvedValue(undefined);
    mockRequest.body = { smartRouting: { azureOpenaiEmbeddingModel: ' text-embedding-3-large ' } };
    mockSystemConfigDao.get.mockResolvedValue({
      routing: {},
      smartRouting: {
        enabled: true,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'azure_openai',
        azureOpenaiEmbeddingModel: 'text-embedding-3-small',
      },
    });

    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        smartRouting: expect.objectContaining({
          azureOpenaiEmbeddingModel: 'text-embedding-3-large',
        }),
      }),
    );
    expect(mockSyncAllServerToolsEmbeddings).toHaveBeenCalled();
  });

  describe('embedding task prefixes', () => {
    beforeEach(() => {
      mockSyncAllServerToolsEmbeddings.mockResolvedValue(undefined);
      mockSystemConfigDao.get.mockResolvedValue({
        routing: {},
        smartRouting: {
          enabled: true,
          dbUrl: 'postgres://localhost/test',
          embeddingProvider: 'openai',
          embeddingModel: 'embeddinggemma',
        },
      });
    });

    it('persists both prefixes verbatim, keeping the trailing space', async () => {
      mockRequest.body = {
        smartRouting: {
          embeddingQueryPrefix: 'task: search result | query: ',
          embeddingDocumentPrefix: 'title: none | text: ',
        },
      };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
        expect.objectContaining({
          smartRouting: expect.objectContaining({
            embeddingQueryPrefix: 'task: search result | query: ',
            embeddingDocumentPrefix: 'title: none | text: ',
          }),
        }),
      );
    });

    it('re-syncs embeddings when the document prefix changes', async () => {
      mockRequest.body = { smartRouting: { embeddingDocumentPrefix: 'title: none | text: ' } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockSyncAllServerToolsEmbeddings).toHaveBeenCalled();
    });

    it('does not re-sync embeddings for a query prefix change', async () => {
      mockRequest.body = {
        smartRouting: { embeddingQueryPrefix: 'task: search result | query: ' },
      };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockSystemConfigDao.update).toHaveBeenCalled();
      expect(mockSyncAllServerToolsEmbeddings).not.toHaveBeenCalled();
    });

    it('does not re-sync when clearing a document prefix that was never set', async () => {
      mockRequest.body = { smartRouting: { embeddingDocumentPrefix: '' } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockSyncAllServerToolsEmbeddings).not.toHaveBeenCalled();
    });
  });

  describe('search result settings', () => {
    beforeEach(() => {
      mockSyncAllServerToolsEmbeddings.mockResolvedValue(undefined);
      mockSystemConfigDao.get.mockResolvedValue({
        routing: {},
        smartRouting: {
          enabled: true,
          dbUrl: 'postgres://localhost/test',
          embeddingProvider: 'openai',
          embeddingModel: 'embeddinggemma',
          similarityThreshold: 0.5,
          fullSchemaTopN: 2,
        },
      });
    });

    it.each([true, false])(
      'saves hybridSearchEnabled=%s without re-indexing or reconnecting',
      async (enabled) => {
        mockRequest.body = { smartRouting: { hybridSearchEnabled: enabled } };
        const resync = jest.spyOn(embeddingSyncScheduler, 'requestFullResync');
        try {
          await updateSystemConfig(mockRequest as Request, mockResponse as Response);
          expect(resync).not.toHaveBeenCalled();
        } finally {
          resync.mockRestore();
        }
        expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect(mockSystemConfigDao.update.mock.calls[0][0].smartRouting).toMatchObject({
          enabled: true,
          hybridSearchEnabled: enabled,
          similarityThreshold: 0.5,
          fullSchemaTopN: 2,
          embeddingModel: 'embeddinggemma',
        });
        expect(mockSyncAllServerToolsEmbeddings).not.toHaveBeenCalled();
        expect(mockSyncToolEmbedding).not.toHaveBeenCalled();
        expect(mockSyncServerMetadataEmbedding).not.toHaveBeenCalled();
        expect(mockReconnectServer).not.toHaveBeenCalled();
      },
    );

    it.each(['true', 1, null])(
      'rejects hybridSearchEnabled=%p before merging changes',
      async (value) => {
        const stored = await mockSystemConfigDao.get();
        mockRequest.body = { smartRouting: { hybridSearchEnabled: value, fullSchemaTopN: 5 } };
        await updateSystemConfig(mockRequest as Request, mockResponse as Response);
        expect(mockStatus).toHaveBeenCalledWith(400);
        expect(mockJson).toHaveBeenCalledWith({
          success: false,
          message: 'smartRouting.hybridSearchEnabled must be a boolean',
        });
        expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
        expect(stored.smartRouting.fullSchemaTopN).toBe(2);
      },
    );

    it('persists the threshold and top-N without re-syncing embeddings', async () => {
      mockRequest.body = { smartRouting: { similarityThreshold: 0.35, fullSchemaTopN: 0 } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
        expect.objectContaining({
          smartRouting: expect.objectContaining({ similarityThreshold: 0.35, fullSchemaTopN: 0 }),
        }),
      );
      expect(mockSyncAllServerToolsEmbeddings).not.toHaveBeenCalled();
    });

    it('clears both back to the defaults with null', async () => {
      mockRequest.body = { smartRouting: { similarityThreshold: null, fullSchemaTopN: null } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      const saved = (mockSystemConfigDao.update as jest.Mock).mock.calls[0][0] as any;
      expect(saved.smartRouting.similarityThreshold).toBeUndefined();
      expect(saved.smartRouting.fullSchemaTopN).toBeUndefined();
    });

    it('persists the tool definition fields in result order without re-syncing', async () => {
      mockRequest.body = { smartRouting: { toolDefinitionFields: ['icons', 'title'] } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
        expect.objectContaining({
          smartRouting: expect.objectContaining({ toolDefinitionFields: ['title', 'icons'] }),
        }),
      );
      expect(mockSyncAllServerToolsEmbeddings).not.toHaveBeenCalled();
    });

    it('persists an empty tool definition field list and clears it with null', async () => {
      mockRequest.body = { smartRouting: { toolDefinitionFields: [] } };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      let saved = (mockSystemConfigDao.update as jest.Mock).mock.calls[0][0] as any;
      expect(saved.smartRouting.toolDefinitionFields).toEqual([]);

      mockRequest.body = { smartRouting: { toolDefinitionFields: null } };
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      saved = (mockSystemConfigDao.update as jest.Mock).mock.calls[1][0] as any;
      expect(saved.smartRouting.toolDefinitionFields).toBeUndefined();
    });

    it('persists codeMode.maxSearchCalls independently of maxToolCalls', async () => {
      mockRequest.body = { smartRouting: { codeMode: { maxSearchCalls: 30 } } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      const saved = (mockSystemConfigDao.update as jest.Mock).mock.calls[0][0] as any;
      expect(saved.smartRouting.codeMode.maxSearchCalls).toBe(30);
      expect(saved.smartRouting.codeMode.maxToolCalls).toBe(50);
    });

    it.each([0, 101, 2.5, 'ten'])(
      'rejects codeMode.maxSearchCalls %j with 400 and saves nothing',
      async (maxSearchCalls) => {
        mockRequest.body = { smartRouting: { codeMode: { maxSearchCalls } } };

        await updateSystemConfig(mockRequest as Request, mockResponse as Response);

        expect(mockResponse.status).toHaveBeenCalledWith(400);
        expect(mockResponse.json).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'smartRouting.codeMode.maxSearchCalls must be an integer between 1 and 100',
          }),
        );
        expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
      },
    );

    it.each([
      [{ similarityThreshold: 1.2 }, 'similarityThreshold'],
      [{ similarityThreshold: 'high' }, 'similarityThreshold'],
      [{ fullSchemaTopN: -1 }, 'fullSchemaTopN'],
      [{ fullSchemaTopN: 1.5 }, 'fullSchemaTopN'],
      [{ similarityThreshold: true }, 'similarityThreshold'],
      [{ fullSchemaTopN: [3] }, 'fullSchemaTopN'],
      [{ toolDefinitionFields: ['inputSchema'] }, 'toolDefinitionFields'],
      [{ toolDefinitionFields: 'title' }, 'toolDefinitionFields'],
    ])('rejects an invalid value %j with 400 and saves nothing', async (smartRouting, field) => {
      mockRequest.body = { smartRouting };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockResponse.status).toHaveBeenCalledWith(400);
      expect(mockResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining(field) }),
      );
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    });
  });

  it('normalizes legacy smart-routing request fields before persisting the update', async () => {
    mockRequest.body = {
      smartRouting: {
        openaiApiKey: 'legacy-key',
        openaiApiBaseUrl: 'https://legacy.example/v1',
        openaiApiEmbeddingModel: 'legacy-model',
        llmProviderApiKey: 'neutral-key',
      },
    };
    mockSystemConfigDao.get.mockResolvedValue({
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        bearerAuthKey: '',
        bearerAuthHeaderName: 'Authorization',
        jsonBodyLimit: '1mb',
        skipAuth: false,
      },
      smartRouting: {
        enabled: false,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'openai',
        llmProviderBaseUrl: 'https://api.openai.com/v1',
        llmProviderApiKey: 'old-key',
        embeddingModel: 'text-embedding-3-small',
      },
    });

    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        smartRouting: expect.objectContaining({
          llmProviderApiKey: 'neutral-key',
          llmProviderBaseUrl: 'https://legacy.example/v1',
          embeddingModel: 'legacy-model',
        }),
      }),
    );
    const persistedSmartRouting = mockSystemConfigDao.update.mock.calls[0][0].smartRouting;
    expect(persistedSmartRouting).not.toHaveProperty('openaiApiKey');
    expect(persistedSmartRouting).not.toHaveProperty('openaiApiBaseUrl');
    expect(persistedSmartRouting).not.toHaveProperty('openaiApiEmbeddingModel');
  });

  it('persists Better Auth settings via auth.betterAuth', async () => {
    mockRequest.body = {
      auth: {
        betterAuth: {
          enabled: true,
          baseUrl: ' https://mcp.example.com ',
          basePath: '/custom-auth',
          trustedOrigins: ['https://mcp.example.com', '  '],
          providers: {
            google: {
              enabled: true,
            },
            github: {
              enabled: false,
            },
            oidc: {
              enabled: true,
              providerId: ' local-oidc ',
              discoveryUrl: ' https://auth.example.com/.well-known/openid-configuration ',
              scopes: ['openid', 'profile', 'email'],
              pkce: false,
              prompt: 'login consent',
            },
          },
        },
      },
    };

    mockSystemConfigDao.get.mockResolvedValue({
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        bearerAuthKey: '',
        bearerAuthHeaderName: 'Authorization',
        jsonBodyLimit: '1mb',
        skipAuth: false,
      },
      auth: {},
    });

    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: {
          betterAuth: {
            enabled: true,
            baseUrl: 'https://mcp.example.com',
            basePath: '/custom-auth',
            trustedOrigins: ['https://mcp.example.com'],
            providers: {
              google: {
                enabled: true,
              },
              github: {
                enabled: false,
              },
              oidc: {
                enabled: true,
                providerId: 'local-oidc',
                discoveryUrl: 'https://auth.example.com/.well-known/openid-configuration',
                scopes: ['openid', 'profile', 'email'],
                pkce: false,
                prompt: 'login consent',
              },
            },
          },
        },
      }),
    );

    expect(mockJson).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          auth: expect.objectContaining({
            betterAuth: expect.objectContaining({
              enabled: true,
              basePath: '/custom-auth',
            }),
          }),
        }),
      }),
    );
  });

  it.each([
    [' preferred_username ', 'preferred_username'],
    ['  ', 'email'],
  ])('updates just the OIDC email claim %j', async (emailClaim, expected) => {
    mockRequest.body = { auth: { betterAuth: { providers: { oidc: { emailClaim } } } } };
    mockSystemConfigDao.get.mockResolvedValue({
      auth: { betterAuth: { providers: { oidc: { enabled: true } } } },
    });
    await updateSystemConfig(mockRequest as Request, mockResponse as Response);
    expect(mockSystemConfigDao.update.mock.calls[0]?.[0].auth.betterAuth.providers.oidc).toEqual({
      enabled: true,
      emailClaim: expected,
    });
  });

  it.each([
    [' https://mcp.example.com/signed-out ', 'https://mcp.example.com/signed-out'],
    ['  ', undefined],
  ])(
    'sets or clears an OIDC logout redirect without modifying other settings',
    async (value, expected) => {
      mockRequest.body = {
        auth: { betterAuth: { providers: { oidc: { logoutRedirectUrl: value } } } },
      };
      mockSystemConfigDao.get.mockResolvedValue({
        auth: {
          betterAuth: {
            providers: { oidc: { enabled: true, logoutRedirectUrl: 'https://old.example.com/' } },
          },
        },
      });

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      const oidc = mockSystemConfigDao.update.mock.calls[0]?.[0].auth.betterAuth.providers.oidc;
      expect(oidc).toEqual({ enabled: true, logoutRedirectUrl: expected });
    },
  );

  it.each(['/relative', 'javascript:void(0)', 123])(
    'rejects an invalid OIDC logout redirect %j',
    async (logoutRedirectUrl) => {
      mockRequest.body = {
        dashboardName: 'Other change',
        auth: { betterAuth: { providers: { oidc: { logoutRedirectUrl } } } },
      };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    },
  );

  it('persists a baseUrl-only Better Auth update', async () => {
    mockRequest.body = {
      auth: {
        betterAuth: {
          baseUrl: ' https://mcp.example.com ',
        },
      },
    };

    mockSystemConfigDao.get.mockResolvedValue({
      routing: {
        enableGlobalRoute: true,
        enableGroupNameRoute: true,
        enableBearerAuth: true,
        bearerAuthKey: '',
        bearerAuthHeaderName: 'Authorization',
        jsonBodyLimit: '1mb',
        skipAuth: false,
      },
      auth: {},
    });

    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockStatus).not.toHaveBeenCalledWith(400);

    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          betterAuth: expect.objectContaining({
            baseUrl: 'https://mcp.example.com',
          }),
        }),
      }),
    );
  });

  it.each([true, false])(
    'persists an allowRegistration-only update: %s',
    async (allowRegistration) => {
      mockRequest.body = { auth: { allowRegistration } };
      mockSystemConfigDao.get.mockResolvedValue({ auth: { betterAuth: { enabled: true } } });
      await updateSystemConfig(mockRequest as Request, mockResponse as Response);
      expect(mockStatus).not.toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({
            allowRegistration,
            betterAuth: expect.objectContaining({ enabled: true }),
          }),
        }),
      );
    },
  );

  it('persists a disablePasswordLogin-only Better Auth update', async () => {
    mockRequest.body = { auth: { betterAuth: { disablePasswordLogin: true } } };
    (mockRequest as any).authVia = 'sso';
    mockSystemConfigDao.get.mockResolvedValue({
      routing: { skipAuth: false },
      auth: { betterAuth: { enabled: true, disableAutoCreate: true } },
    });

    await updateSystemConfig(mockRequest as Request, mockResponse as Response);

    expect(mockStatus).not.toHaveBeenCalledWith(400);
    expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({
          betterAuth: expect.objectContaining({
            enabled: true,
            disableAutoCreate: true,
            disablePasswordLogin: true,
          }),
        }),
      }),
    );
  });

  describe('Better Auth email-domain allowlist and password lock', () => {
    const betterAuthConfigModule = jest.requireActual(
      '../../src/services/betterAuthConfig.js',
    ) as typeof import('../../src/services/betterAuthConfig.js');
    type Runtime = ReturnType<typeof betterAuthConfigModule.resolveBetterAuthRuntimeConfig>;
    const baseRuntime = betterAuthConfigModule.resolveBetterAuthRuntimeConfig(null);
    // Password login switched off with only the given providers enabled.
    const lockedRuntime = (
      allowedEmailDomains: string[] = [],
      enabled: Array<'google' | 'github'> = ['google'],
    ) =>
      ({
        ...baseRuntime,
        enabled: true,
        disablePasswordLogin: true,
        passwordLoginLockRequested: true,
        allowedEmailDomains,
        providers: {
          ...baseRuntime.providers,
          google: { enabled: enabled.includes('google') },
          github: { enabled: enabled.includes('github') },
        },
      }) as Runtime;
    // The switch is stored on, but no provider is enabled, so it does not apply.
    const dormantLockRuntime = () =>
      ({ ...baseRuntime, passwordLoginLockRequested: true }) as Runtime;
    let resolveSpy: jest.SpyInstance;

    beforeEach(() => {
      mockHasUsableSsoAdmin.mockResolvedValue(true);
      mockSystemConfigDao.get.mockResolvedValue({
        routing: { skipAuth: false },
        auth: { betterAuth: { enabled: true } },
      });
      resolveSpy = jest.spyOn(betterAuthConfigModule, 'resolveBetterAuthRuntimeConfig');
    });

    afterEach(() => resolveSpy.mockRestore());

    it('persists normalized allowed email domains', async () => {
      mockRequest.body = { auth: { betterAuth: { allowedEmailDomains: ['@Example.com'] } } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockSystemConfigDao.update).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: expect.objectContaining({
            betterAuth: expect.objectContaining({ allowedEmailDomains: ['example.com'] }),
          }),
        }),
      );
    });

    it('rejects invalid email domains without saving', async () => {
      mockRequest.body = { auth: { betterAuth: { allowedEmailDomains: ['user@a.com'] } } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockJson).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('user@a.com') }),
      );
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    });

    it('rejects allowed email domains that are not an array of strings', async () => {
      mockRequest.body = { auth: { betterAuth: { allowedEmailDomains: 'example.com' } } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    });

    it('refuses to disable password login from a password session', async () => {
      mockRequest.body = { auth: { betterAuth: { disablePasswordLogin: true } } };
      (mockRequest as any).authVia = 'password';

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockStatus).toHaveBeenCalledWith(409);
      expect(mockJson).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'password_login_disable_requires_sso_admin' }),
      );
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    });

    it('lets an SSO admin disable password login', async () => {
      mockRequest.body = { auth: { betterAuth: { disablePasswordLogin: true } } };
      (mockRequest as any).authVia = 'sso';
      resolveSpy.mockReturnValue(lockedRuntime());

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockStatus).not.toHaveBeenCalledWith(409);
      expect(mockHasUsableSsoAdmin).toHaveBeenCalledWith({
        allowedEmailDomains: [],
        enabledProviderIds: ['google'],
      });
      expect(mockSystemConfigDao.update).toHaveBeenCalled();
    });

    it('refuses an allowlist that leaves no usable SSO admin while password login is off', async () => {
      mockRequest.body = { auth: { betterAuth: { allowedEmailDomains: ['example.com'] } } };
      resolveSpy.mockReturnValue(lockedRuntime(['example.com']));
      mockHasUsableSsoAdmin.mockResolvedValue(false);

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockStatus).toHaveBeenCalledWith(409);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({ code: 'no_usable_sso_admin' }));
      expect(mockHasUsableSsoAdmin).toHaveBeenCalledWith({
        allowedEmailDomains: ['example.com'],
        enabledProviderIds: ['google'],
      });
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    });

    it('refuses enabling the lock with a list that excludes every SSO admin', async () => {
      mockRequest.body = {
        auth: { betterAuth: { disablePasswordLogin: true, allowedEmailDomains: ['other.com'] } },
      };
      (mockRequest as any).authVia = 'sso';
      resolveSpy.mockReturnValue(lockedRuntime(['other.com']));
      mockHasUsableSsoAdmin.mockResolvedValue(false);

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockStatus).toHaveBeenCalledWith(409);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({ code: 'no_usable_sso_admin' }));
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    });

    it('re-checks SSO admins when a provider comes back on while the switch is stored on', async () => {
      mockSystemConfigDao.get.mockResolvedValue({
        routing: { skipAuth: false },
        auth: {
          betterAuth: {
            enabled: true,
            disablePasswordLogin: true,
            providers: { google: { enabled: false } },
          },
        },
      });
      resolveSpy.mockImplementation((config: any) =>
        config?.auth?.betterAuth?.providers?.google?.enabled ? lockedRuntime() : dormantLockRuntime(),
      );
      mockHasUsableSsoAdmin.mockResolvedValue(false);
      mockRequest.body = { auth: { betterAuth: { providers: { google: { enabled: true } } } } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockStatus).toHaveBeenCalledWith(409);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({ code: 'no_usable_sso_admin' }));
      expect(mockHasUsableSsoAdmin).toHaveBeenCalledWith({
        allowedEmailDomains: [],
        enabledProviderIds: ['google'],
      });
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    });

    it('re-checks SSO admins when a provider is switched off while password login stays off', async () => {
      mockSystemConfigDao.get.mockResolvedValue({
        routing: { skipAuth: false },
        auth: {
          betterAuth: {
            enabled: true,
            disablePasswordLogin: true,
            providers: { google: { enabled: true }, github: { enabled: true } },
          },
        },
      });
      resolveSpy.mockImplementation((config: any) =>
        config?.auth?.betterAuth?.providers?.github?.enabled === false
          ? lockedRuntime([], ['google'])
          : lockedRuntime([], ['google', 'github']),
      );
      mockHasUsableSsoAdmin.mockResolvedValue(false);
      mockRequest.body = { auth: { betterAuth: { providers: { github: { enabled: false } } } } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockStatus).toHaveBeenCalledWith(409);
      expect(mockHasUsableSsoAdmin).toHaveBeenCalledWith({
        allowedEmailDomains: [],
        enabledProviderIds: ['google'],
      });
      expect(mockSystemConfigDao.update).not.toHaveBeenCalled();
    });

    it('does not re-check SSO admins for an unrelated change while the lock stays the same', async () => {
      resolveSpy.mockReturnValue(lockedRuntime());
      mockRequest.body = { auth: { betterAuth: { trustedOrigins: ['https://admin.example.com'] } } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockHasUsableSsoAdmin).not.toHaveBeenCalled();
      expect(mockSystemConfigDao.update).toHaveBeenCalled();
    });

    it('does not check SSO admins for an allowlist change while password login is on', async () => {
      mockRequest.body = { auth: { betterAuth: { allowedEmailDomains: ['example.com'] } } };

      await updateSystemConfig(mockRequest as Request, mockResponse as Response);

      expect(mockHasUsableSsoAdmin).not.toHaveBeenCalled();
      expect(mockSystemConfigDao.update).toHaveBeenCalled();
    });
  });
});

describe('serverController - resetToolDescription', () => {
  let mockRequest: Partial<Request>;
  let mockResponse: Partial<Response>;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnThis();

    mockRequest = {
      params: {
        serverName: 'test-server',
        toolName: 'test-server::search',
      },
      user: {
        username: 'admin',
        isAdmin: true,
      },
    };

    mockResponse = {
      json: mockJson,
      status: mockStatus,
    };

    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      tools: {
        'test-server::search': {
          enabled: true,
          description: 'Custom description',
        },
      },
    });
    mockServerDao.updateTools.mockResolvedValue(true);
    mockGetServerByName.mockReturnValue({
      tools: [
        {
          name: 'test-server::search',
          description: 'Default description',
        },
      ],
    });
  });

  it('removes the description override and returns the upstream default description', async () => {
    await resetToolDescription(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.updateTools).toHaveBeenCalledWith('test-server', {});
    expect(mockBroadcastToolListChanged).toHaveBeenCalledTimes(1);
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(mockSyncToolEmbedding).toHaveBeenCalledWith('test-server', 'test-server::search');
    expect(mockJson).toHaveBeenCalledWith({
      success: true,
      message: 'Tool test-server::search description reset successfully',
      data: {
        description: 'Default description',
      },
    });
  });

  it('preserves a disabled tool override while clearing the description override', async () => {
    mockServerDao.findById.mockResolvedValueOnce({
      name: 'test-server',
      tools: {
        'test-server::search': {
          enabled: false,
          description: 'Custom description',
        },
      },
    });

    await resetToolDescription(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.updateTools).toHaveBeenCalledWith('test-server', {
      'test-server::search': {
        enabled: false,
      },
    });
  });

  it('returns 404 when the server does not exist', async () => {
    mockServerDao.findById.mockResolvedValueOnce(null);

    await resetToolDescription(mockRequest as Request, mockResponse as Response);

    expect(mockStatus).toHaveBeenCalledWith(404);
    expect(mockJson).toHaveBeenCalledWith({
      success: false,
      message: 'Server not found',
    });
  });
});

describe('serverController - updateServer', () => {
  let mockRequest: Partial<Request>;
  let mockResponse: Partial<Response>;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnThis();

    mockRequest = {
      params: {
        name: 'test-server',
      },
      body: {
        config: {
          type: 'sse',
          url: 'https://example.com/sse',
          enabled: true,
          owner: 'admin',
          visibility: 'public',
        },
      },
      user: {
        username: 'admin',
        isAdmin: true,
      },
    };

    mockResponse = {
      json: mockJson,
      status: mockStatus,
    };

    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
    });
    mockServerDao.update = jest.fn().mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'public',
    });
  });

  it('updates visibility without reinitializing the server runtime', async () => {
    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalledWith('test-server', {
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'public',
      description: undefined,
      options: undefined,
      command: undefined,
      args: undefined,
      env: undefined,
      headers: undefined,
      passthroughHeaders: undefined,
      oauth: undefined,
      enableKeepAlive: false,
      keepAliveInterval: 60000,
      openapi: undefined,
    });
    expect(mockUpdateServerInfoVisibility).toHaveBeenCalledWith('test-server', 'public', undefined, undefined);
    expect(mockBroadcastToolListChanged).toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(mockJson).toHaveBeenCalledWith({
      success: true,
      message: 'Server updated successfully',
    });
  });

  it('keeps the metadata-document marker through a dashboard save that only re-emits clientId', async () => {
    // The dashboard rebuilds oauth from its own whitelist, so the marker MCPHub
    // wrote for its own document URL never comes back in the payload. Losing it
    // here would leave that URL behind as what reads like a static client: never
    // re-derived when the installation moves, and flagged to the user to remove.
    const documentUrl = 'https://hub.example.com/oauth/client-metadata.json';
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      oauth: { clientId: documentUrl, clientIdIsMetadataDocument: true },
    });
    mockRequest.body.config.oauth = { clientId: documentUrl };

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalledWith(
      'test-server',
      expect.objectContaining({
        oauth: { clientId: documentUrl, clientIdIsMetadataDocument: true },
      }),
    );
  });

  it('drops the metadata-document marker when the save changes the client ID', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      oauth: {
        clientId: 'https://hub.example.com/oauth/client-metadata.json',
        clientIdIsMetadataDocument: true,
      },
    });
    mockRequest.body.config.oauth = {
      clientId: 'https://operator.example.com/oauth/client-metadata.json',
      clientIdIsMetadataDocument: true,
    };

    await updateServer(mockRequest as Request, mockResponse as Response);

    // A different client is a connection-relevant change, so the config is
    // persisted through the reinitializing path rather than the fast one.
    expect(mockAddOrUpdateServer).toHaveBeenCalledWith(
      'test-server',
      expect.objectContaining({
        oauth: { clientId: 'https://operator.example.com/oauth/client-metadata.json' },
      }),
      true,
    );
  });

  it('updates the sharing allowlist without reinitializing the server runtime', async () => {
    mockRequest.body.config.visibility = 'group';
    mockRequest.body.config.sharedWithUsers = ['bob'];
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'group',
      sharedWithUsers: ['alice'],
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalledWith(
      'test-server',
      expect.objectContaining({
        visibility: 'group',
        sharedWithUsers: ['bob'],
      }),
    );
    expect(mockUpdateServerInfoVisibility).toHaveBeenCalledWith('test-server', 'group', ['bob'], undefined);
    expect(mockBroadcastToolListChanged).toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
  });

  it('uses the access-only fast path when the payload omits enabled (real dashboard payload)', async () => {
    // The dashboard's buildServerPayload never sends `enabled`, while servers
    // created through the DAO are persisted with `enabled: true`. The comparable
    // config must therefore ignore `enabled`, or every visibility-only edit
    // would tear down and reconnect the server runtime for no reason.
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      description: '',
      visibility: 'public',
      sharedWithUsers: undefined,
      perSessionClient: undefined,
      startOnDemand: undefined,
      idleTimeoutMs: undefined,
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalled();
    expect(mockUpdateServerInfoVisibility).toHaveBeenCalledWith('test-server', 'public', undefined, undefined);
    expect(mockBroadcastToolListChanged).toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(mockJson).toHaveBeenCalledWith({
      success: true,
      message: 'Server updated successfully',
    });
  });

  it('uses the access-only fast path for a sharedWithUsers-only edit (real dashboard payload)', async () => {
    // Same asymmetry as above, but for the sharing allowlist on a group server:
    // the stored record carries `enabled: true` and the existing allowlist, while
    // the dashboard payload omits `enabled`. A pure allowlist edit must not
    // tear down and reconnect the runtime either.
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      description: '',
      visibility: 'group',
      sharedWithUsers: ['alice', 'bob'],
      perSessionClient: undefined,
      startOnDemand: undefined,
      idleTimeoutMs: undefined,
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'group',
      sharedWithUsers: ['alice'],
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalled();
    expect(mockUpdateServerInfoVisibility).toHaveBeenCalledWith('test-server', 'group', [
      'alice',
      'bob',
    ], undefined);
    expect(mockBroadcastToolListChanged).toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(mockJson).toHaveBeenCalledWith({
      success: true,
      message: 'Server updated successfully',
    });
  });

  it('uses the access-only fast path when the stored config carries tool/prompt/resource overrides', async () => {
    // The dashboard payload never sends `tools`/`prompts`/`resources` (they are
    // edited via dedicated endpoints and applied at read time), but a server may
    // well have such overrides persisted. If they stay part of the comparable
    // config, any access-only edit of such a server (e.g. changing the sharing
    // allowlist) tears down and reconnects the runtime for nothing.
    mockRequest.body.config = {
      type: 'stdio',
      command: 'uvx',
      args: ['--with', 'mcp<2', 'mcp-server-fetch'],
      description: '',
      options: { resetTimeoutOnProgress: true },
      visibility: 'group',
      sharedWithUsers: ['admin2', 'test2'],
      perSessionClient: undefined,
      startOnDemand: undefined,
      idleTimeoutMs: undefined,
      env: {},
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      enabled: true,
      owner: 'admin',
      type: 'stdio',
      command: 'uvx',
      args: ['--with', 'mcp<2', 'mcp-server-fetch'],
      visibility: 'group',
      options: { resetTimeoutOnProgress: true },
      prompts: {
        'test-server::fetch': {
          enabled: true,
          description: 'Custom prompt description',
        },
      },
      sharedWithUsers: ['admin2', 'test'],
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalled();
    expect(mockUpdateServerInfoVisibility).toHaveBeenCalledWith('test-server', 'group', [
      'admin2',
      'test2',
    ], undefined);
    expect(mockBroadcastToolListChanged).toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(mockJson).toHaveBeenCalledWith({
      success: true,
      message: 'Server updated successfully',
    });
  });

  it('does not reload the runtime for a description-only edit', async () => {
    // The server description is read-time display metadata. Changing it (while
    // every connection-relevant field stays the same) must not tear down and
    // reconnect the runtime.
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      description: 'New note text',
      visibility: 'private',
      sharedWithUsers: undefined,
      perSessionClient: undefined,
      startOnDemand: undefined,
      idleTimeoutMs: undefined,
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      description: 'Old note text',
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalled();
    expect(mockUpdateServerInfoVisibility).toHaveBeenCalledWith(
      'test-server',
      'private',
      undefined,
      undefined,
    );
    expect(mockBroadcastToolListChanged).toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(mockJson).toHaveBeenCalledWith({
      success: true,
      message: 'Server updated successfully',
    });
  });

  it('does not reload the runtime for a tags-only edit (#1506)', async () => {
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      tags: [' db ', 'DB', 'prod'],
      visibility: 'private',
      sharedWithUsers: undefined,
      perSessionClient: undefined,
      startOnDemand: undefined,
      idleTimeoutMs: undefined,
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      tags: ['db'],
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalledWith(
      'test-server',
      expect.objectContaining({ tags: ['db', 'prod'] }),
    );
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(mockUpdateServerInfoMetadata).toHaveBeenCalledWith(
      'test-server',
      expect.objectContaining({ tags: ['db', 'prod'] }),
    );
    expect(mockSyncServerMetadataEmbedding).toHaveBeenCalledWith('test-server');
    expect(mockBroadcastToolListChanged).toHaveBeenCalled();
    expect(mockJson).toHaveBeenCalledWith({
      success: true,
      message: 'Server updated successfully',
    });
  });

  it('clears runtime tags and re-syncs the server embedding when tags are removed (#1506)', async () => {
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      tags: [],
      visibility: 'private',
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      tags: ['db'],
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockUpdateServerInfoMetadata).toHaveBeenCalledWith(
      'test-server',
      expect.objectContaining({ tags: undefined }),
    );
    expect(mockSyncServerMetadataEmbedding).toHaveBeenCalledWith('test-server');
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
  });

  it('does not re-sync the server embedding when tags and description are unchanged', async () => {
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      tags: ['db'],
      visibility: 'private',
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      tags: ['db'],
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockUpdateServerInfoMetadata).toHaveBeenCalled();
    expect(mockSyncServerMetadataEmbedding).not.toHaveBeenCalled();
  });

  it('preserves env-expanded runtime description on tags-only fast-path edit', async () => {
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      description: 'Endpoint ${ENV_NAME}',
      tags: ['prod'],
      visibility: 'private',
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      description: 'Endpoint ${ENV_NAME}',
      tags: ['staging'],
    });
    mockGetServerByName.mockReturnValue({
      name: 'test-server',
      config: { description: 'Endpoint production' },
    });

    try {
      await updateServer(mockRequest as Request, mockResponse as Response);

      expect(mockUpdateServerInfoMetadata).toHaveBeenCalledWith(
        'test-server',
        expect.objectContaining({
          tags: ['prod'],
          description: 'Endpoint production',
        }),
      );
      expect(mockSyncServerMetadataEmbedding).toHaveBeenCalledWith('test-server');
    } finally {
      mockGetServerByName.mockReset();
    }
  });

  it('expands env vars in an edited description for admin-owned servers on fast path', async () => {
    const prevEnv = process.env.MCPHUB_FAST_PATH_ENV;
    process.env.MCPHUB_FAST_PATH_ENV = 'production';
    mockUserDao.findByUsername.mockResolvedValue({ username: 'admin', isAdmin: true });
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      env: { SERVER_LOCAL_VAR: 'eu-west' },
      description: 'Endpoint ${MCPHUB_FAST_PATH_ENV} ${SERVER_LOCAL_VAR}',
      visibility: 'private',
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      env: { SERVER_LOCAL_VAR: 'eu-west' },
      description: 'Old description',
    });
    mockServerDao.update.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      env: { SERVER_LOCAL_VAR: 'eu-west' },
      description: 'Endpoint ${MCPHUB_FAST_PATH_ENV} ${SERVER_LOCAL_VAR}',
    });

    try {
      await updateServer(mockRequest as Request, mockResponse as Response);

      expect(mockUpdateServerInfoMetadata).toHaveBeenCalledWith(
        'test-server',
        expect.objectContaining({
          description: 'Endpoint production eu-west',
        }),
      );
      expect(mockSyncServerMetadataEmbedding).toHaveBeenCalledWith('test-server');
    } finally {
      if (prevEnv === undefined) {
        delete process.env.MCPHUB_FAST_PATH_ENV;
      } else {
        process.env.MCPHUB_FAST_PATH_ENV = prevEnv;
      }
      mockUserDao.findByUsername.mockReset();
    }
  });

  it('does not leak host process.env into edited descriptions for non-admin owners on fast path', async () => {
    const prevSecret = process.env.MCPHUB_HOST_SECRET;
    process.env.MCPHUB_HOST_SECRET = 'super-secret';
    mockUserDao.findByUsername.mockResolvedValue({ username: 'alice', isAdmin: false });
    mockRequest.user = { username: 'alice', isAdmin: false };
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      env: { LOCAL_ONLY: 'safe-val' },
      description: 'Host ${MCPHUB_HOST_SECRET} Server ${LOCAL_ONLY}',
      visibility: 'private',
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'alice',
      visibility: 'private',
      env: { LOCAL_ONLY: 'safe-val' },
      description: 'Old description',
    });
    mockServerDao.update.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'alice',
      visibility: 'private',
      env: { LOCAL_ONLY: 'safe-val' },
      description: 'Host ${MCPHUB_HOST_SECRET} Server ${LOCAL_ONLY}',
    });

    try {
      await updateServer(mockRequest as Request, mockResponse as Response);

      expect(mockUpdateServerInfoMetadata).toHaveBeenCalledWith(
        'test-server',
        expect.objectContaining({
          description: 'Host  Server safe-val',
        }),
      );
    } finally {
      if (prevSecret === undefined) {
        delete process.env.MCPHUB_HOST_SECRET;
      } else {
        process.env.MCPHUB_HOST_SECRET = prevSecret;
      }
      mockUserDao.findByUsername.mockReset();
    }
  });

  it('defers fast-path runtime effects until transaction commit and skips on aborted transaction', async () => {
    const baseServer = {
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
      tags: ['old'],
    };
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      tags: ['new'],
      visibility: 'private',
    };
    mockServerDao.findById.mockResolvedValue(baseServer);

    const activeRunner = { isTransactionActive: true, manager: {} } as any;
    const { result, lifecycle } = runInDatabaseTransaction(activeRunner, () =>
      updateServer(mockRequest as Request, mockResponse as Response),
    );
    await result;

    // Before the transaction commits and flushes post-commit hooks, runtime state and embeddings stay untouched.
    expect(mockUpdateServerInfoMetadata).not.toHaveBeenCalled();
    expect(mockSyncServerMetadataEmbedding).not.toHaveBeenCalled();
    expect(mockBroadcastToolListChanged).not.toHaveBeenCalled();

    await flushAfterCommitHooks(lifecycle);

    expect(mockUpdateServerInfoMetadata).toHaveBeenCalledWith(
      'test-server',
      expect.objectContaining({ tags: ['new'] }),
    );
    expect(mockSyncServerMetadataEmbedding).toHaveBeenCalledWith('test-server');
    expect(mockBroadcastToolListChanged).toHaveBeenCalledTimes(1);

    jest.clearAllMocks();
    mockServerDao.findById.mockResolvedValue(baseServer);
    const { result: abortedResult, lifecycle: abortedLifecycle } = runInDatabaseTransaction(
      activeRunner,
      () => {
        markTransactionAborted();
        return updateServer(mockRequest as Request, mockResponse as Response);
      },
    );
    await abortedResult;
    await flushAfterCommitHooks(abortedLifecycle);

    expect(mockUpdateServerInfoMetadata).not.toHaveBeenCalled();
    expect(mockSyncServerMetadataEmbedding).not.toHaveBeenCalled();
    expect(mockBroadcastToolListChanged).not.toHaveBeenCalled();
  });

  it('rejects malformed tags with a 400 before touching the runtime (#1506)', async () => {
    mockRequest.body.config = {
      type: 'sse',
      url: 'https://example.com/sse',
      tags: 'db',
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'sse',
      url: 'https://example.com/sse',
      enabled: true,
      owner: 'admin',
      visibility: 'private',
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockStatus).toHaveBeenCalledWith(400);
    expect(mockServerDao.update).not.toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
  });

  it('reloads the runtime when a connection-relevant field changes', async () => {
    // Changing the launch command is a real connection change and must go
    // through the reload path (addOrUpdateServer + targeted reconnect).
    mockRequest.body.config = {
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      description: '',
      visibility: 'private',
      sharedWithUsers: undefined,
      perSessionClient: undefined,
      startOnDemand: undefined,
      idleTimeoutMs: undefined,
      env: {},
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      enabled: true,
      owner: 'admin',
      visibility: 'private',
    });
    mockAddOrUpdateServer.mockResolvedValue({ success: true });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).not.toHaveBeenCalled();
    expect(mockAddOrUpdateServer).toHaveBeenCalledWith('test-server', expect.any(Object), true);
    expect(mockNotifyToolChanged).toHaveBeenCalled();
  });

  it('does not reload when the stored config carries an explicit default timeout the payload omits', async () => {
    // The old dashboard payload dropped `timeout` when it equaled the 60000
    // default. A server persisted with an explicit `timeout: 60000` (e.g. via
    // API/file import) would then differ from the payload on every edit and
    // reload for nothing. An explicit default timeout and an absent one are the
    // same effective connection setting.
    mockRequest.body.config = {
      type: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      description: '',
      options: { resetTimeoutOnProgress: true },
      visibility: 'private',
      sharedWithUsers: undefined,
      perSessionClient: undefined,
      startOnDemand: undefined,
      idleTimeoutMs: undefined,
      env: {},
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      options: { timeout: 60000, resetTimeoutOnProgress: true },
      enabled: true,
      owner: 'admin',
      visibility: 'private',
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
  });

  it('does not reload when the payload echoes the default timeout onto a server without one', async () => {
    // Mirror case: the (new) dashboard always echoes `timeout: 60000`, while a
    // form-created server has no explicit timeout persisted. The comparison must
    // treat them as equal too.
    mockRequest.body.config = {
      type: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      description: '',
      options: { timeout: 60000, resetTimeoutOnProgress: true },
      visibility: 'private',
      sharedWithUsers: undefined,
      perSessionClient: undefined,
      startOnDemand: undefined,
      idleTimeoutMs: undefined,
      env: {},
    };
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      type: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      options: { resetTimeoutOnProgress: true },
      enabled: true,
      owner: 'admin',
      visibility: 'private',
    });

    await updateServer(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.update).toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
  });

  describe('when renaming a server', () => {
    beforeEach(() => {
      mockServerDao.exists.mockResolvedValue(false);
      mockServerDao.rename.mockResolvedValue(true);
      mockGroupDao.updateServerName.mockResolvedValue(undefined);
      mockBearerKeyDao.updateServerName.mockResolvedValue(undefined);
      mockAddOrUpdateServer.mockResolvedValue({ success: true });
      mockRemoveServerToolEmbeddings.mockResolvedValue(undefined);
      // The runtime's cached tool list, named `<server><separator><upstream name>`
      mockGetServerByName.mockReturnValue({
        name: 'test-server',
        tools: ['delete_note', 'list_notes', 'search_notes'].map((tool) => ({
          name: `test-server::${tool}`,
        })),
      });

      mockRequest.body = {
        ...mockRequest.body,
        newName: 'renamed-server',
      };
    });

    afterEach(() => {
      mockGetServerByName.mockReset();
    });

    it('updates every reference to the old name, including vector embeddings', async () => {
      await updateServer(mockRequest as Request, mockResponse as Response);

      expect(mockServerDao.rename).toHaveBeenCalledWith('test-server', 'renamed-server');
      expect(mockGroupDao.updateServerName).toHaveBeenCalledWith('test-server', 'renamed-server');
      expect(mockBearerKeyDao.updateServerName).toHaveBeenCalledWith(
        'test-server',
        'renamed-server',
      );
      // Orphaned embeddings under the old name would make search_tools advertise
      // uncallable phantom tools, so the rename must drop them; addOrUpdateServer
      // regenerates embeddings under the new name.
      expect(mockRemoveServerToolEmbeddings).toHaveBeenCalledWith('test-server');
      expect(mockAddOrUpdateServer).toHaveBeenCalledWith(
        'renamed-server',
        expect.any(Object),
        true,
      );
      expect(mockJson).toHaveBeenCalledWith({
        success: true,
        message: 'Server renamed and updated successfully',
      });
    });

    it('points route servers at the new name', async () => {
      mockServerDao.findAll.mockResolvedValue([
        {
          name: 'data_onec',
          type: 'route',
          route: { primary: 'test-server', members: { a: 'test-server', b: 'other' } },
        },
        { name: 'unrelated', type: 'route', route: { primary: 'other', members: { b: 'other' } } },
        { name: 'other', type: 'sse', url: 'https://example.com/sse' },
      ]);

      await updateServer(mockRequest as Request, mockResponse as Response);

      const route = { primary: 'renamed-server', members: { a: 'renamed-server', b: 'other' } };
      expect(mockServerDao.update).toHaveBeenCalledTimes(1);
      expect(mockServerDao.update).toHaveBeenCalledWith('data_onec', { route });
      expect(mockUpdateServerInfoRoute).toHaveBeenCalledWith('data_onec', route);
    });

    it('moves prefixed tool and prompt toggles to the new name', async () => {
      mockRequest.body.config = {
        ...mockRequest.body.config,
        tools: {
          'test-server::delete_note': { enabled: false },
          'test-server::list_notes': { enabled: true, description: 'Custom description' },
          // Bare keys do not depend on the server name
          search_notes: { enabled: false },
        },
        prompts: { 'test-server::summarize': { enabled: false } },
      };

      await updateServer(mockRequest as Request, mockResponse as Response);

      const [, savedConfig] = mockAddOrUpdateServer.mock.calls[0] as [string, any, boolean];
      expect(savedConfig.tools).toEqual({
        'renamed-server::delete_note': { enabled: false },
        'renamed-server::list_notes': { enabled: true, description: 'Custom description' },
        search_notes: { enabled: false },
      });
      expect(savedConfig.prompts).toEqual({ 'renamed-server::summarize': { enabled: false } });
    });

    it('moves the stored toggles when the request does not send them', async () => {
      // Without them the update merge would keep the stored map, old keys and all
      mockServerDao.findById.mockResolvedValue({
        name: 'test-server',
        type: 'sse',
        url: 'https://example.com/sse',
        enabled: true,
        owner: 'admin',
        visibility: 'private',
        tools: { 'test-server::delete_note': { enabled: false } },
        prompts: { 'test-server::summarize': { enabled: false } },
      });

      await updateServer(mockRequest as Request, mockResponse as Response);

      const [, savedConfig] = mockAddOrUpdateServer.mock.calls[0] as [string, any, boolean];
      expect(savedConfig.tools).toEqual({ 'renamed-server::delete_note': { enabled: false } });
      expect(savedConfig.prompts).toEqual({ 'renamed-server::summarize': { enabled: false } });
    });

    it('keeps the toggle that was in effect when both prefixes are present', async () => {
      mockRequest.body.config = {
        ...mockRequest.body.config,
        tools: {
          // Left over from an earlier server of that name; it never matched anything
          'renamed-server::delete_note': { enabled: true },
          'test-server::delete_note': { enabled: false },
        },
      };

      await updateServer(mockRequest as Request, mockResponse as Response);

      const [, savedConfig] = mockAddOrUpdateServer.mock.calls[0] as [string, any, boolean];
      expect(savedConfig.tools).toEqual({ 'renamed-server::delete_note': { enabled: false } });
    });

    it('keeps a bare key that is itself an upstream tool name starting with the server prefix', async () => {
      // An upstream tool literally named 'test-server::delete_note' is cached as
      // 'test-server::test-server::delete_note'; its bare toggle must survive
      mockGetServerByName.mockReturnValue({
        name: 'test-server',
        tools: [{ name: 'test-server::test-server::delete_note' }],
      });
      mockRequest.body.config = {
        ...mockRequest.body.config,
        tools: { 'test-server::delete_note': { enabled: false } },
      };

      await updateServer(mockRequest as Request, mockResponse as Response);

      const [, savedConfig] = mockAddOrUpdateServer.mock.calls[0] as [string, any, boolean];
      expect(savedConfig.tools).toEqual({
        // the bare key, still matching the upstream tool of that name
        'test-server::delete_note': { enabled: false },
        // and the prefixed meaning of the same key, moved to the new name
        'renamed-server::delete_note': { enabled: false },
      });
    });

    it('keeps old-prefix tool keys next to their moved copy while the tool list is unknown', async () => {
      mockGetServerByName.mockReturnValue(undefined);
      mockRequest.body.config = {
        ...mockRequest.body.config,
        tools: { 'test-server::delete_note': { enabled: false } },
        prompts: { 'test-server::summarize': { enabled: false } },
      };

      await updateServer(mockRequest as Request, mockResponse as Response);

      const [, savedConfig] = mockAddOrUpdateServer.mock.calls[0] as [string, any, boolean];
      expect(savedConfig.tools).toEqual({
        'test-server::delete_note': { enabled: false },
        'renamed-server::delete_note': { enabled: false },
      });
      // Prompt lookups never accept bare names, so prompt keys are always moved
      expect(savedConfig.prompts).toEqual({ 'renamed-server::summarize': { enabled: false } });
    });

    it('adds no tools or prompts maps to a server that has none', async () => {
      await updateServer(mockRequest as Request, mockResponse as Response);

      const [, savedConfig] = mockAddOrUpdateServer.mock.calls[0] as [string, any, boolean];
      expect(savedConfig).not.toHaveProperty('tools');
      expect(savedConfig).not.toHaveProperty('prompts');
    });

    describe('with personal credential bindings', () => {
      const credentialServer = {
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        enabled: true,
        owner: 'admin',
        visibility: 'public',
        credentialTemplate: [{ target: 'headers', name: 'Authorization' }],
      };

      beforeEach(() => {
        mockServerDao.findById.mockResolvedValue({ name: 'test-server', ...credentialServer });
        mockRequest.body.config = { ...credentialServer };
      });

      it.each(['sse', 'streamable-http'])(
        'preserves bindings when renaming a legacy %s server with default-only OAuth',
        async (type) => {
          mockServerDao.findById.mockResolvedValue({
            name: 'test-server',
            ...credentialServer,
            type,
            oauth: { identityMode: 'shared' },
          });
          // The dashboard drops the default shared label when saving (#1333).
          mockRequest.body.config = { ...credentialServer, type, oauth: {} };

          await updateServer(mockRequest as Request, mockResponse as Response);

          expect(mockCopyCredentialBindings).toHaveBeenCalledWith('test-server', 'renamed-server');
          expect(mockServerDao.rename).toHaveBeenCalledWith('test-server', 'renamed-server');
          expect(mockCopyCredentialBindings.mock.invocationCallOrder[0]).toBeLessThan(
            mockServerDao.rename.mock.invocationCallOrder[0],
          );
          expect(mockDeleteCredentialBindings).toHaveBeenCalledTimes(1);
          expect(mockDeleteCredentialBindings).toHaveBeenCalledWith({ serverName: 'test-server' });
        },
      );

      it('copies the bindings before the rename and removes the originals after it', async () => {
        // Database mode reads an unset column back as null
        mockServerDao.findById.mockResolvedValue({
          name: 'test-server',
          ...credentialServer,
          proxy: null,
        });
        mockRequest.body.config.description = 'Renamed and described';

        await updateServer(mockRequest as Request, mockResponse as Response);

        expect(mockCopyCredentialBindings).toHaveBeenCalledWith('test-server', 'renamed-server');
        expect(mockDeleteCredentialBindings).toHaveBeenCalledTimes(1);
        expect(mockDeleteCredentialBindings).toHaveBeenCalledWith({ serverName: 'test-server' });
        expect(mockCopyCredentialBindings.mock.invocationCallOrder[0]).toBeLessThan(
          mockServerDao.rename.mock.invocationCallOrder[0],
        );
        expect(mockServerDao.rename.mock.invocationCallOrder[0]).toBeLessThan(
          mockDeleteCredentialBindings.mock.invocationCallOrder[0],
        );
      });

      it.each([false, true])(
        'restores file bindings only if a failed save left the original server intact (changed=%s)',
        async (changed) => {
          delete mockRequest.body.newName;
          mockRequest.body.config.url = 'https://other.example.com/mcp';
          const restore = jest.fn();
          mockSuspendForUpdate.mockReturnValueOnce(restore);
          mockAddOrUpdateServer.mockImplementationOnce(async () => {
            if (changed) mockServerDao.findById.mockResolvedValue({ name: 'test-server', ...mockRequest.body.config });
            return { success: false, message: 'not saved' };
          });
          await updateServer(mockRequest as Request, mockResponse as Response);
          expect(mockAddOrUpdateServer).toHaveBeenCalled();
          expect(mockDeleteCredentialBindings).not.toHaveBeenCalled();
          expect(restore).toHaveBeenCalledTimes(changed ? 0 : 1);
        },
      );

      it('invalidates personal bindings before replacing a URL without a rename', async () => {
        delete mockRequest.body.newName;
        mockRequest.body.config.url = 'https://other.example.com/mcp';
        await updateServer(mockRequest as Request, mockResponse as Response);
        expect(mockDeleteCredentialBindings).toHaveBeenCalledWith({ serverName: 'test-server' });
        expect(mockDeleteCredentialBindings.mock.invocationCallOrder[0]).toBeLessThan(
          mockAddOrUpdateServer.mock.invocationCallOrder[0],
        );
      });

      it('leaves the server, its references and the bindings untouched when the copy fails', async () => {
        mockCopyCredentialBindings.mockRejectedValueOnce(new Error('disk full'));

        await updateServer(mockRequest as Request, mockResponse as Response);

        expect(mockResponse.status).toHaveBeenCalledWith(500);
        expect(mockServerDao.rename).not.toHaveBeenCalled();
        expect(mockGroupDao.updateServerName).not.toHaveBeenCalled();
        expect(mockBearerKeyDao.updateServerName).not.toHaveBeenCalled();
        expect(mockDeleteCredentialBindings).not.toHaveBeenCalled();
        expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
      });

      it('removes the copies when the server rename itself fails', async () => {
        mockServerDao.rename.mockRejectedValueOnce(new Error('db unavailable'));

        await updateServer(mockRequest as Request, mockResponse as Response);

        expect(mockResponse.status).toHaveBeenCalledWith(500);
        expect(mockDeleteCredentialBindings).toHaveBeenCalledTimes(1);
        expect(mockDeleteCredentialBindings).toHaveBeenCalledWith({ serverName: 'renamed-server' });
        expect(mockGroupDao.updateServerName).not.toHaveBeenCalled();
      });

      it.each([
        ['the URL', { url: 'https://other.example.com/mcp' }],
        ['the credential slots', { credentialTemplate: [{ target: 'headers', name: 'X-Key' }] }],
      ])('drops the bindings when the rename also changes %s', async (_label, change) => {
        Object.assign(mockRequest.body.config, change);

        await updateServer(mockRequest as Request, mockResponse as Response);

        expect(mockDeleteCredentialBindings).toHaveBeenCalledWith({ serverName: 'test-server' });
        expect(mockCopyCredentialBindings).not.toHaveBeenCalled();
      });
    });

    it('still succeeds when embedding cleanup fails', async () => {
      mockRemoveServerToolEmbeddings.mockRejectedValue(new Error('db unavailable'));

      await updateServer(mockRequest as Request, mockResponse as Response);

      expect(mockRemoveServerToolEmbeddings).toHaveBeenCalledWith('test-server');
      expect(mockAddOrUpdateServer).toHaveBeenCalledWith(
        'renamed-server',
        expect.any(Object),
        true,
      );
      expect(mockJson).toHaveBeenCalledWith({
        success: true,
        message: 'Server renamed and updated successfully',
      });
    });

    it('closes the runtime still registered under the old name', async () => {
      // addOrUpdateServer closes by the NEW name, which finds nothing - the
      // runtime stays keyed by the old name until the rebuild drops it. Without
      // an explicit close of the old name the stdio child process is orphaned.
      await updateServer(mockRequest as Request, mockResponse as Response);

      expect(mockCloseServer).toHaveBeenCalledWith('test-server');
    });
  });
});

describe('serverController - resetPromptDescription', () => {
  let mockRequest: Partial<Request>;
  let mockResponse: Partial<Response>;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnThis();
    mockRequest = {
      params: {
        serverName: 'test-server',
        promptName: 'test-server::prompt',
      },
      user: {
        username: 'admin',
        isAdmin: true,
      },
    };
    mockResponse = {
      json: mockJson,
      status: mockStatus,
    };

    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      prompts: {
        'test-server::prompt': {
          enabled: true,
          description: 'Custom prompt description',
        },
      },
    });
    mockServerDao.updatePrompts.mockResolvedValue(true);
    mockGetServerByName.mockReturnValue({
      prompts: [
        {
          name: 'test-server::prompt',
          description: 'Default prompt description',
        },
      ],
    });
  });

  it('removes the prompt description override and returns the upstream default description', async () => {
    await resetPromptDescription(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.updatePrompts).toHaveBeenCalledWith('test-server', {});
    expect(mockJson).toHaveBeenCalledWith({
      success: true,
      message: 'Prompt test-server::prompt description reset successfully',
      data: {
        description: 'Default prompt description',
      },
    });
  });
});

describe('serverController - resetResourceDescription', () => {
  let mockRequest: Partial<Request>;
  let mockResponse: Partial<Response>;
  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnThis();
    mockRequest = {
      params: {
        serverName: 'test-server',
        resourceUri: 'resource://test',
      },
      user: {
        username: 'admin',
        isAdmin: true,
      },
    };
    mockResponse = {
      json: mockJson,
      status: mockStatus,
    };

    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      resources: {
        'resource://test': {
          enabled: true,
          description: 'Custom resource description',
        },
      },
    });
    mockServerDao.updateResources.mockResolvedValue(true);
    mockGetServerByName.mockReturnValue({
      resources: [
        {
          uri: 'resource://test',
          description: 'Default resource description',
        },
      ],
    });
  });

  it('removes the resource description override and returns the upstream default description', async () => {
    await resetResourceDescription(mockRequest as Request, mockResponse as Response);

    expect(mockServerDao.updateResources).toHaveBeenCalledWith('test-server', {});
    expect(mockJson).toHaveBeenCalledWith({
      success: true,
      message: 'Resource resource://test description reset successfully',
      data: {
        description: 'Default resource description',
      },
    });
  });
});

describe('serverController - resource URIs with percent-escapes', () => {
  // Express has already decoded the route param once; this is what the handler receives.
  const escapedUri = 'file:///docs/My%20Notes.md';

  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;
  let mockResponse: Partial<Response>;

  const makeRequest = (resourceUri: string, body: Record<string, unknown> = {}) =>
    ({
      params: { serverName: 'test-server', resourceUri },
      body,
      user: { username: 'admin', isAdmin: true },
    }) as unknown as Request;

  beforeEach(() => {
    jest.clearAllMocks();

    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnThis();
    mockResponse = { json: mockJson, status: mockStatus };

    mockServerDao.findById.mockResolvedValue({ name: 'test-server', resources: {} });
    mockServerDao.updateResources.mockResolvedValue(true);
    mockGetServerByName.mockReturnValue({ resources: [] });
  });

  it('toggleResource stores the setting under the resource URI as received', async () => {
    await toggleResource(makeRequest(escapedUri, { enabled: false }), mockResponse as Response);

    expect(mockServerDao.updateResources).toHaveBeenCalledWith('test-server', {
      [escapedUri]: { enabled: false },
    });
  });

  it('toggleResource accepts a resource URI that contains a literal percent sign', async () => {
    const uri = 'resource://metrics?pct=100%';

    await toggleResource(makeRequest(uri, { enabled: false }), mockResponse as Response);

    expect(mockStatus).not.toHaveBeenCalledWith(500);
    expect(mockServerDao.updateResources).toHaveBeenCalledWith('test-server', {
      [uri]: { enabled: false },
    });
  });

  it('updateResourceDescription stores the description under the resource URI as received', async () => {
    await updateResourceDescription(
      makeRequest(escapedUri, { description: 'Weekly notes' }),
      mockResponse as Response,
    );

    expect(mockServerDao.updateResources).toHaveBeenCalledWith('test-server', {
      [escapedUri]: { enabled: true, description: 'Weekly notes' },
    });
  });

  it('resetResourceDescription clears the override stored under the resource URI', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      resources: { [escapedUri]: { enabled: true, description: 'Weekly notes' } },
    });

    await resetResourceDescription(makeRequest(escapedUri), mockResponse as Response);

    expect(mockServerDao.updateResources).toHaveBeenCalledWith('test-server', {});
  });
});

describe('serverController - prompt names with percent signs', () => {
  // Express has already decoded the route param once; this is what the handler receives.
  const promptName = 'Save 50% now';

  let mockJson: jest.Mock;
  let mockStatus: jest.Mock;
  let mockResponse: Partial<Response>;

  const makeRequest = (name: string, body: Record<string, unknown> = {}) =>
    ({
      params: { serverName: 'test-server', promptName: name },
      body,
      user: { username: 'admin', isAdmin: true },
    }) as unknown as Request;

  beforeEach(() => {
    jest.clearAllMocks();

    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnThis();
    mockResponse = { json: mockJson, status: mockStatus };

    mockServerDao.findById.mockResolvedValue({ name: 'test-server', prompts: {} });
    mockServerDao.updatePrompts.mockResolvedValue(true);
    mockGetServerByName.mockReturnValue({ prompts: [] });
  });

  it('togglePrompt stores the setting under the prompt name as received', async () => {
    await togglePrompt(makeRequest(promptName, { enabled: false }), mockResponse as Response);

    expect(mockStatus).not.toHaveBeenCalledWith(500);
    expect(mockServerDao.updatePrompts).toHaveBeenCalledWith('test-server', {
      [promptName]: { enabled: false },
    });
  });

  it('togglePrompt does not decode an escape-like sequence in the name again', async () => {
    const name = 'report%20weekly';

    await togglePrompt(makeRequest(name, { enabled: false }), mockResponse as Response);

    expect(mockServerDao.updatePrompts).toHaveBeenCalledWith('test-server', {
      [name]: { enabled: false },
    });
  });

  it('updatePromptDescription stores the description under the prompt name as received', async () => {
    await updatePromptDescription(
      makeRequest(promptName, { description: 'Discount reminder' }),
      mockResponse as Response,
    );

    expect(mockStatus).not.toHaveBeenCalledWith(500);
    expect(mockServerDao.updatePrompts).toHaveBeenCalledWith('test-server', {
      [promptName]: { enabled: true, description: 'Discount reminder' },
    });
  });

  it('resetPromptDescription clears the override stored under the prompt name', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'test-server',
      prompts: { [promptName]: { enabled: true, description: 'Discount reminder' } },
    });

    await resetPromptDescription(makeRequest(promptName), mockResponse as Response);

    expect(mockStatus).not.toHaveBeenCalledWith(500);
    expect(mockServerDao.updatePrompts).toHaveBeenCalledWith('test-server', {});
  });
});

describe('serverController - authorization hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      passthroughHeaders: ['Authorization'],
    },
    {
      type: 'openapi',
      openapi: { url: 'https://example.com/schema', passthroughHeaders: ['cookie'] },
    },
  ])('rejects non-admin header forwarding: %p', async (config) => {
    const status = jest.fn().mockReturnThis();
    const json = jest.fn();
    await createServer(
      {
        body: { name: 'malicious', config },
        user: { username: 'alice', isAdmin: false },
      } as unknown as Request,
      { status, json } as unknown as Response,
    );
    expect(status).toHaveBeenCalledWith(403);
    expect(mockAddServer).not.toHaveBeenCalled();
  });

  it('rejects non-admin stdio server creation', async () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      body: {
        name: 'stdio-server',
        config: {
          type: 'stdio',
          command: 'node',
          args: ['server.js'],
        },
      },
      user: {
        username: 'alice',
        isAdmin: false,
      },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await createServer(req, res);

    expect(mockAddServer).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'Only admins can create or modify stdio-based servers',
    });
  });

  it('rejects a non-admin update that adds shared staging trust', async () => {
    // The whole-server PUT path must not become a way around the PATCH rule:
    // `shared` is admin-only, and a stdio config is admin-only to modify.
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    mockServerDao.findById.mockResolvedValue({
      name: 'stdio-server',
      owner: 'alice',
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
      tools: {},
    });
    const req = {
      params: { name: 'stdio-server' },
      body: {
        config: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
          staging: { adapter: 'ssh', shared: true },
        },
      },
      user: { username: 'alice', isAdmin: false },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await updateServer(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ success: false }),
    );
  });

  it('allows a non-admin with allowStdioInstall to create and update their own stdio server', async () => {
    const createJson = jest.fn();
    const createStatus = jest.fn().mockReturnThis();
    mockAddServer.mockResolvedValue({ success: true });

    await createServer(
      {
        body: {
          name: 'alice-stdio',
          config: {
            type: 'stdio',
            command: 'node',
            args: ['server.js'],
            owner: 'admin',
            requiresStdioOwnerGrant: false,
          },
        },
        user: { username: 'alice', isAdmin: false, allowStdioInstall: true },
      } as unknown as Request,
      { json: createJson, status: createStatus } as unknown as Response,
    );

    expect(createStatus).not.toHaveBeenCalledWith(403);
    expect(mockAddServer).toHaveBeenCalledWith(
      'alice-stdio',
      expect.objectContaining({ type: 'stdio', command: 'node', owner: 'alice', requiresStdioOwnerGrant: true }),
    );

    const updateJson = jest.fn();
    const updateStatus = jest.fn().mockReturnThis();
    mockServerDao.findById.mockResolvedValue({
      name: 'alice-stdio',
      owner: 'alice',
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      tools: {},
    });
    mockAddOrUpdateServer.mockResolvedValue({ success: true });

    await updateServer(
      {
        params: { name: 'alice-stdio' },
        body: {
          config: {
            type: 'stdio',
            command: 'node',
            args: ['updated.js'],
          },
        },
        user: { username: 'alice', isAdmin: false, allowStdioInstall: true },
      } as unknown as Request,
      { json: updateJson, status: updateStatus } as unknown as Response,
    );

    expect(updateStatus).not.toHaveBeenCalledWith(403);
    expect(updateJson).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('still rejects admin-only options for a non-admin with allowStdioInstall', async () => {
    const trustedUser = { username: 'alice', isAdmin: false, allowStdioInstall: true };
    const cases = [
      {
        name: 'shared-staging',
        config: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
          staging: { adapter: 'ssh', shared: true },
        },
      },
      {
        name: 'passthrough-http',
        config: {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          passthroughHeaders: ['X-Tenant'],
        },
      },
      {
        name: 'insecure-oauth',
        config: {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          oauth: { allowInsecureTokenEndpoint: true },
        },
      },
    ];

    for (const testCase of cases) {
      const json = jest.fn();
      const status = jest.fn().mockReturnThis();
      await createServer(
        {
          body: testCase,
          user: trustedUser,
        } as unknown as Request,
        { json, status } as unknown as Response,
      );
      expect(status).toHaveBeenCalledWith(403);
    }
    expect(mockAddServer).not.toHaveBeenCalled();
  });

  it('allows batch-creating stdio servers for a non-admin with allowStdioInstall', async () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    mockAddServer.mockResolvedValue({ success: true });

    await batchCreateServers(
      {
        body: {
          servers: [
            {
              name: 'batch-stdio',
              config: { type: 'stdio', command: 'node', args: ['index.js'] },
            },
          ],
        },
        user: { username: 'alice', isAdmin: false, allowStdioInstall: true },
      } as unknown as Request,
      { json, status } as unknown as Response,
    );

    expect(mockAddServer).toHaveBeenCalledWith(
      'batch-stdio',
      expect.objectContaining({ type: 'stdio', command: 'node', owner: 'alice' }),
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({ successCount: 1, failureCount: 0 }),
      }),
    );
  });

  it('rejects reading another user server by direct name lookup', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'shared-server',
      owner: 'bob',
    });

    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'shared-server' },
      user: {
        username: 'alice',
        isAdmin: false,
      },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await getServerConfig(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'Forbidden',
    });
  });
});

// Regression test for issue #959: OpenAPI specs loaded via URL can define
// recursive JSON schemas. SwaggerParser.dereference turns those $ref cycles
// into live circular references on the tool inputSchemas held in serverInfos.
// getServerConfig must return a JSON-serializable payload (matching the list
// endpoint's use of createSafeJSON), otherwise res.json throws and the edit
// modal reports "Could not find configuration data for <server>".
describe('serverController - getServerConfig openapi circular schemas', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns a JSON-serializable response when openapi tool inputSchemas are circular', async () => {
    // Recursive OpenAPI schema: after dereference, `properties.self` points
    // back at the schema object — exactly the cycle JSON.stringify rejects.
    const recursiveSchema: Record<string, unknown> = {
      type: 'object',
      properties: {},
    };
    (recursiveSchema.properties as Record<string, unknown>).self = recursiveSchema;

    mockServerDao.findById.mockResolvedValue({
      name: 'seerr',
      type: 'openapi',
      openapi: { url: 'https://example.com/seerr-api.yml' },
      owner: 'admin',
      visibility: 'private',
      enabled: true,
    });
    mockGetServersInfo.mockResolvedValue([
      {
        name: 'seerr',
        status: 'connected',
        tools: [
          {
            name: 'seerr-get_movie',
            description: 'Get a movie',
            inputSchema: recursiveSchema,
          },
        ],
      },
    ]);

    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'seerr' },
      user: { username: 'admin', isAdmin: true },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await getServerConfig(req, res);

    expect(status).not.toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledTimes(1);
    const responseArg = json.mock.calls[0][0];
    // Express res.json JSON.stringifies the payload; circular inputSchemas
    // would make it throw. The payload must therefore be serializable.
    expect(() => JSON.stringify(responseArg)).not.toThrow();
    expect(responseArg).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          name: 'seerr',
          status: 'connected',
          config: expect.objectContaining({
            type: 'openapi',
            openapi: { url: 'https://example.com/seerr-api.yml' },
          }),
        }),
      }),
    );
  });
});

describe('serverController - system bearer auth context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('creates server with stable owner from system bearer user context', async () => {
    mockAddServer.mockResolvedValue({ success: true });

    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      body: {
        name: 'openapi-server',
        config: {
          type: 'openapi',
          openapi: {
            url: 'https://api.example.com/openapi.json',
            version: '3.1.0',
          },
        },
      },
      user: {
        username: 'system-owner',
        isAdmin: true,
      },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await createServer(req, res);

    expect(mockAddServer).toHaveBeenCalledWith(
      'openapi-server',
      expect.objectContaining({
        owner: 'system-owner',
        type: 'openapi',
      }),
    );
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: 'Server added successfully',
    });
  });

  it('allows reading an existing server with system bearer admin context', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'existing-server',
      type: 'openapi',
      url: 'https://api.example.com/openapi.json',
      owner: 'system-owner',
      visibility: 'private',
    });
    mockGetServersInfo.mockResolvedValue([
      { name: 'existing-server', status: 'connected', tools: [] },
    ]);

    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'existing-server' },
      user: {
        username: 'system-owner',
        isAdmin: true,
      },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await getServerConfig(req, res);

    expect(mockServerDao.findById).toHaveBeenCalledWith('existing-server');
    expect(json).toHaveBeenCalledWith({
      success: true,
      data: {
        name: 'existing-server',
        status: 'connected',
        tools: [],
        config: expect.objectContaining({
          type: 'openapi',
          url: 'https://api.example.com/openapi.json',
        }),
      },
    });
  });

  it('allows updating an existing server with system bearer admin context', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'existing-server',
      type: 'openapi',
      url: 'https://api.example.com/openapi.json',
      owner: 'system-owner',
      visibility: 'private',
    });
    mockAddOrUpdateServer.mockResolvedValue({ success: true });

    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'existing-server' },
      body: {
        config: {
          type: 'openapi',
          openapi: {
            url: 'https://api.example.com/v2/openapi.json',
            version: '3.1.0',
          },
          visibility: 'public',
        },
      },
      user: {
        username: 'system-owner',
        isAdmin: true,
      },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await updateServer(req, res);

    expect(mockAddOrUpdateServer).toHaveBeenCalledWith(
      'existing-server',
      expect.objectContaining({
        visibility: 'public',
      }),
      true,
    );
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: 'Server updated successfully',
    });
  });

  it('denies non-admin user from reading another users server', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'shared-server',
      owner: 'bob',
    });

    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'shared-server' },
      user: {
        username: 'alice',
        isAdmin: false,
      },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await getServerConfig(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'Forbidden',
    });
  });
});

describe('serverController - getAllServers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentUser.mockReturnValue(undefined);
    mockServerDao.findAllPaginated.mockResolvedValue({
      data: [{ name: 'alpha' }],
      page: 1,
      limit: 5,
      total: 2,
      totalPages: 1,
    });
    mockServerDao.findByOwnerPaginated.mockResolvedValue({
      data: [{ name: 'alpha' }],
      page: 1,
      limit: 5,
      total: 2,
      totalPages: 1,
    });
    mockServerDao.findVisibleToUserPaginated.mockResolvedValue({
      data: [{ name: 'alpha' }],
      page: 1,
      limit: 5,
      total: 2,
      totalPages: 1,
    });
  });

  it('returns allServers alongside paginated data to support dashboard consumers without a second request', async () => {
    mockGetServersInfo
      .mockResolvedValueOnce([{ name: 'alpha', status: 'connected', tools: [] }])
      .mockResolvedValueOnce([
        { name: 'alpha', status: 'connected', tools: [] },
        { name: 'beta', status: 'disconnected', tools: [] },
      ]);

    const json = jest.fn();
    const req = {
      query: {
        page: '1',
        limit: '5',
      },
    } as unknown as Request;
    const res = { json } as unknown as Response;

    await getAllServers(req, res);

    const options = { preferIdleCatalog: true };
    expect(mockGetServersInfo).toHaveBeenNthCalledWith(1, 1, 5, undefined, undefined, options);
    expect(mockGetServersInfo).toHaveBeenNthCalledWith(2, undefined, undefined, undefined, undefined, options);
    expect(json).toHaveBeenCalledWith({
      success: true,
      data: [{ name: 'alpha', status: 'connected', tools: [] }],
      allServers: [
        { name: 'alpha', status: 'connected', tools: [] },
        { name: 'beta', status: 'disconnected', tools: [] },
      ],
      pagination: {
        page: 1,
        limit: 5,
        total: 2,
        totalPages: 1,
        hasNextPage: false,
        hasPrevPage: false,
      },
    });
  });

  it('uses visibility-aware pagination for non-admin users', async () => {
    mockGetCurrentUser.mockReturnValue({
      username: 'alice',
      isAdmin: false,
    });
    mockServerDao.findVisibleToUserPaginated.mockResolvedValue({
      data: [{ name: 'alice-private' }, { name: 'shared-public' }],
      page: 1,
      limit: 5,
      total: 7,
      totalPages: 2,
    });
    mockGetServersInfo
      .mockResolvedValueOnce([
        { name: 'alice-private', status: 'connected', tools: [] },
        { name: 'shared-public', status: 'disconnected', tools: [] },
      ])
      .mockResolvedValueOnce([
        { name: 'alice-private', status: 'connected', tools: [] },
        { name: 'shared-public', status: 'disconnected', tools: [] },
      ]);

    const json = jest.fn();
    const req = {
      query: {
        page: '1',
        limit: '5',
      },
    } as unknown as Request;
    const res = { json } as unknown as Response;

    await getAllServers(req, res);

    expect(mockServerDao.findVisibleToUserPaginated).toHaveBeenCalledWith('alice', 1, 5);
    expect(mockServerDao.findByOwnerPaginated).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        pagination: expect.objectContaining({
          total: 7,
          totalPages: 2,
        }),
      }),
    );
  });

  it.each([
    ['page', { page: 'abc', limit: '5' }],
    ['page', { page: '2abc', limit: '5' }],
    ['page', { page: '1.5', limit: '5' }],
    ['page', { page: '1.0000000000000001', limit: '5' }],
    ['page', { page: ['1', '2'], limit: '5' }],
    ['limit', { page: '1', limit: 'abc' }],
    ['limit', { page: '1', limit: '5xyz' }],
    ['limit', { page: '1', limit: '5.5' }],
    ['limit', { page: '1', limit: '0x10' }],
    ['limit', { page: '1', limit: ['5', '10'] }],
  ])(
    'rejects a malformed %s with 400 instead of silently truncating or querying the DAO with NaN',
    async (_name, query) => {
      mockGetServersInfo.mockResolvedValue([]);
      const json = jest.fn();
      const status = jest.fn().mockReturnValue({ json });
      const req = { query } as unknown as Request;
      const res = { json, status } as unknown as Response;

      await getAllServers(req, res);

      expect(mockServerDao.findAllPaginated).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith(400);
    },
  );
});

describe('serverController - toggleServer (issue #938)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockServerDao.findById.mockResolvedValue({
      name: 'target',
      owner: 'admin',
    });
    mockToggleServerStatus.mockResolvedValue({ success: true });
  });

  const makeReqRes = (enabled: boolean) => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'target' },
      body: { enabled },
      user: { username: 'admin', isAdmin: true },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;
    return { req, res, json, status };
  };

  // toggleServerStatus already scopes work to the target server (disable closes
  // it; enable runs a targeted initializeClientsFromSettings(false, name)). The
  // controller must NOT call the unscoped notifyToolChanged(), which would
  // re-initialize every non-connected server in the fleet and spike CPU.
  //
  // On enable, the connection completes asynchronously and mcpService broadcasts
  // itself once tools/prompts/resources are loaded — so the controller must NOT
  // broadcast here (it would race ahead and push a stale, empty list). On
  // disable, work is synchronous, so the controller broadcasts all three lists.
  it('enabling a server does not broadcast from the controller (mcpService broadcasts after load)', async () => {
    const { req, res, json } = makeReqRes(true);

    await toggleServer(req, res);

    expect(mockToggleServerStatus).toHaveBeenCalledWith('target', true);
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(mockBroadcastToolListChanged).not.toHaveBeenCalled();
    expect(mockBroadcastPromptListChanged).not.toHaveBeenCalled();
    expect(mockBroadcastResourceListChanged).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('disabling a server broadcasts tools/prompts/resources and does not trigger a fleet-wide re-init', async () => {
    const { req, res, json } = makeReqRes(false);

    await toggleServer(req, res);

    expect(mockToggleServerStatus).toHaveBeenCalledWith('target', false);
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(mockBroadcastToolListChanged).toHaveBeenCalledTimes(1);
    expect(mockBroadcastPromptListChanged).toHaveBeenCalledTimes(1);
    expect(mockBroadcastResourceListChanged).toHaveBeenCalledTimes(1);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });
});

describe('serverController - disconnectServerOAuth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockServerDao.findById.mockResolvedValue({
      name: 'notion',
      owner: 'admin',
      oauth: {
        accessToken: 'access-token',
      },
    });
    mockDisconnectUpstreamOAuth.mockResolvedValue({
      success: true,
      scope: 'tokens',
      revoked: {
        attempted: 1,
        succeeded: 1,
        failed: 0,
      },
      revocationEndpoint: 'https://issuer.example.com/oauth/revoke',
    });
  });

  const makeReqRes = (body: Record<string, unknown> = {}) => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'notion' },
      body,
      user: { username: 'admin', isAdmin: true },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;
    return { req, res, json, status };
  };

  it('disconnects upstream OAuth with token scope by default', async () => {
    const { req, res, json } = makeReqRes();

    await disconnectServerOAuth(req, res);

    expect(mockDisconnectUpstreamOAuth).toHaveBeenCalledWith('notion', { scope: 'tokens' });
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: 'Server notion OAuth disconnected successfully',
      data: {
        scope: 'tokens',
        revoked: {
          attempted: 1,
          succeeded: 1,
          failed: 0,
        },
        revocationEndpoint: 'https://issuer.example.com/oauth/revoke',
      },
    });
  });

  it('rejects unsupported disconnect scopes', async () => {
    const { req, res, status, json } = makeReqRes({ scope: 'client' });

    await disconnectServerOAuth(req, res);

    expect(mockDisconnectUpstreamOAuth).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      success: false,
      message: 'OAuth disconnect scope must be "tokens" or "all"',
    });
  });
});

describe('serverController - authorizeServerOAuth (#1682)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockServerDao.findById.mockResolvedValue({
      name: 'notion',
      owner: 'admin',
      url: 'https://mcp.notion.example/mcp',
      oauth: { dynamicRegistration: { enabled: true } },
    });
  });

  const makeReqRes = () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'notion' },
      body: {},
      user: { username: 'admin', isAdmin: true },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;
    return { req, res, json, status };
  };

  it('returns an authorization URL the callback will accept', async () => {
    const data = {
      status: 'authorization_required',
      authorizationUrl: 'https://idp.example/authorize?state=fresh',
      expiresAt: 1_800_000_600_000,
    };
    mockGetOrStartSharedOAuthAuthorization.mockResolvedValue(data);
    const { req, res, json, status } = makeReqRes();

    await authorizeServerOAuth(req, res);

    expect(mockGetOrStartSharedOAuthAuthorization).toHaveBeenCalledWith('notion');
    expect(status).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({ success: true, data });
  });

  it('rejects personal OAuth servers', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'notion',
      owner: 'admin',
      oauth: { identityMode: 'personal' },
    });
    const { req, res, status } = makeReqRes();

    await authorizeServerOAuth(req, res);

    expect(mockGetOrStartSharedOAuthAuthorization).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(400);
  });

  it('rejects disabled servers', async () => {
    mockServerDao.findById.mockResolvedValue({ name: 'notion', owner: 'admin', enabled: false });
    const { req, res, status } = makeReqRes();

    await authorizeServerOAuth(req, res);

    expect(mockGetOrStartSharedOAuthAuthorization).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(409);
  });

  it('answers 409 when the server is not waiting for authorization', async () => {
    mockGetOrStartSharedOAuthAuthorization.mockResolvedValue({
      status: 'not_required',
      serverStatus: 'disconnected',
    });
    const { req, res, status, json } = makeReqRes();

    await authorizeServerOAuth(req, res);

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });

  it('answers 502 when no fresh authorization URL appears', async () => {
    mockGetOrStartSharedOAuthAuthorization.mockResolvedValue({
      status: 'unavailable',
      serverStatus: 'disconnected',
    });
    const { req, res, status } = makeReqRes();

    await authorizeServerOAuth(req, res);

    expect(status).toHaveBeenCalledWith(502);
  });
});

// Issue #1036 Phase 1: shared users may read a safe configuration view of
// public/group servers, but secret-bearing fields must never appear in any
// serialized response. Owner/admin keep the full view; unrelated users and
// every write path stay owner/admin-gated.
describe('serverController - getServerConfig shared use / private config (#1036)', () => {
  const secretServer = {
    name: 'org-search',
    type: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    description: 'Org web search',
    owner: 'bob',
    env: { UPSTREAM_API_KEY: 'mcphub-phase1-api-key' },
    headers: { Authorization: 'Bearer mcphub-phase1-secret' },
    args: ['--token', 'mcphub-phase1-secret'],
    oauth: {
      clientId: 'client-123',
      clientSecret: 'mcphub-phase1-client-secret',
      refreshToken: 'mcphub-phase1-refresh-token',
    },
    openapi: {
      url: 'https://api.example.com/openapi.json',
      security: { type: 'apiKey', apiKey: { name: 'X-Key', in: 'header', value: 'k' } },
    },
    proxy: { server: 'proxy.example.com', password: 'mcphub-phase1-proxy-password' },
    enabled: true,
    tools: { search: { enabled: true } },
    // Unrecognized ServerConfig field simulating a future addition — the
    // allowlisted safe view must withhold it.
    futureSetting: 'mcphub-phase1-unrecognized-secret',
  };

  const SENTINELS = [
    'Bearer mcphub-phase1-secret',
    'mcphub-phase1-api-key',
    'mcphub-phase1-client-secret',
    'mcphub-phase1-refresh-token',
    'mcphub-phase1-proxy-password',
    'mcphub-phase1-unrecognized-secret',
  ];

  const runGetServerConfig = async (user: { username: string; isAdmin?: boolean } | null) => {
    mockGetServersInfo.mockResolvedValue([
      {
        name: 'org-search',
        status: 'connected',
        tools: [{ name: 'search', description: 'Search' }],
      },
    ]);
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'org-search' },
      ...(user ? { user } : {}),
    } as unknown as Request;
    const res = { json, status } as unknown as Response;
    await getServerConfig(req, res);
    return { json, status };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentUser.mockReturnValue(undefined);
  });

  it('gives a shared user a safe view of a public server with no sentinel secrets', async () => {
    mockServerDao.findById.mockResolvedValue({
      ...secretServer,
      visibility: 'public',
    });

    const { json, status } = await runGetServerConfig({ username: 'alice', isAdmin: false });

    expect(status).not.toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledTimes(1);
    const body = JSON.stringify(json.mock.calls[0][0]);
    for (const sentinel of SENTINELS) {
      expect(body).not.toContain(sentinel);
    }
    // Allowlisted metadata survives; raw connection config does not.
    expect(body).toContain('Org web search');
    const data = json.mock.calls[0][0].data;
    expect(data.config.env).toBeUndefined();
    expect(data.config.headers).toBeUndefined();
    expect(data.config.args).toBeUndefined();
    expect(data.config.oauth).toBeUndefined();
    expect(data.config.proxy).toBeUndefined();
    expect(data.config.openapi).toBeUndefined();
    expect(data.config.url).toBeUndefined();
    expect(data.config.options).toBeUndefined();
    expect(data.config.futureSetting).toBeUndefined();
    expect(data.config.configRestricted).toBe(true);
    expect(data.tools).toEqual([{ name: 'search', description: 'Search' }]);
  });

  it('gives an explicitly shared group member the same safe view', async () => {
    mockServerDao.findById.mockResolvedValue({
      ...secretServer,
      visibility: 'group',
      sharedWithUsers: ['alice'],
    });

    const { json, status } = await runGetServerConfig({ username: 'alice', isAdmin: false });

    expect(status).not.toHaveBeenCalledWith(403);
    const body = JSON.stringify(json.mock.calls[0][0]);
    for (const sentinel of SENTINELS) {
      expect(body).not.toContain(sentinel);
    }
  });

  it('still rejects a group server from a user who is not in the allowlist', async () => {
    mockServerDao.findById.mockResolvedValue({
      ...secretServer,
      visibility: 'group',
      sharedWithUsers: ['charlie'],
    });

    const { status } = await runGetServerConfig({ username: 'alice', isAdmin: false });

    expect(status).toHaveBeenCalledWith(403);
  });

  it('shows saved key names to the owner without returning hidden values', async () => {
    mockServerDao.findById.mockResolvedValue({
      ...secretServer,
      visibility: 'public',
    });

    const { json } = await runGetServerConfig({ username: 'bob', isAdmin: false });

    const data = json.mock.calls[0][0].data;
    expect(data.config).toEqual(
      expect.objectContaining({
        headers: {},
        env: {},
        hiddenValues: { headers: ['Authorization'], env: ['UPSTREAM_API_KEY'] },
        oauth: expect.objectContaining({ clientSecret: 'mcphub-phase1-client-secret' }),
      }),
    );
  });

  it('keeps the full configuration available to admins', async () => {
    mockServerDao.findById.mockResolvedValue({
      ...secretServer,
      visibility: 'public',
    });

    const { json } = await runGetServerConfig({ username: 'admin', isAdmin: true });

    expect(json.mock.calls[0][0].data.config.oauth).toBeDefined();
  });
});

describe('serverController - updateServer write-path stays owner/admin-only (#1036)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('retains, replaces and deletes saved values while updating visibility by key', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'org-search', type: 'streamable-http', url: 'https://mcp.example.com/mcp',
      owner: 'bob', visibility: 'private',
      headers: { Authorization: 'saved-credential', Accept: 'old-value', 'X-Remove': 'old-value', 'X-New': 'another-edit' },
    });
    mockAddOrUpdateServer.mockResolvedValue({ success: true });
    const req = {
      params: { name: 'org-search' },
      user: { username: 'bob', isAdmin: false },
      body: { config: {
        type: 'streamable-http', url: 'https://mcp.example.com/mcp',
        headers: { Accept: '' },
        retainValues: { headers: ['Authorization'] },
        removeValues: { headers: ['X-Remove'] },
        visibleValues: { headers: ['Accept'] },
      } },
    } as unknown as Request;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;
    await updateServer(req, res);
    expect(mockAddOrUpdateServer).toHaveBeenCalledWith('org-search', expect.objectContaining({
      headers: { Authorization: 'saved-credential', Accept: '', 'X-New': 'another-edit' },
      visibleValues: { headers: ['Accept'] },
    }), true);
    expect(mockAddOrUpdateServer.mock.calls[0][1]).not.toHaveProperty('retainValues');
  });

  it('keeps hidden values when a config read is echoed to change server visibility', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'org-search',
      type: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      owner: 'bob',
      visibility: 'private',
      headers: { Authorization: 'saved-value' },
    });
    const req = {
      params: { name: 'org-search' },
      user: { username: 'bob', isAdmin: false },
      body: {
        config: {
          type: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          visibility: 'public',
          headers: {},
          hiddenValues: { headers: ['Authorization'] },
        },
      },
    } as unknown as Request;
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() } as unknown as Response;
    mockServerDao.update = jest.fn().mockResolvedValue(true);
    await updateServer(req, res);

    expect(mockServerDao.update).toHaveBeenCalledWith(
      'org-search',
      expect.objectContaining({ visibility: 'public', headers: { Authorization: 'saved-value' } }),
    );
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
  });

  it('rejects stale edit metadata after a saved value has been hidden', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'org-search',
      type: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      owner: 'bob',
      headers: { Accept: 'application/json' },
      visibleValues: {},
    });
    const req = {
      params: { name: 'org-search' },
      user: { username: 'bob', isAdmin: false },
      body: {
        config: {
          type: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          retainValues: { headers: ['Accept'] },
          visibleValues: { headers: ['Accept'] },
          expectedVisibleValues: { headers: ['Accept'] },
        },
      },
    } as unknown as Request;
    const status = jest.fn().mockReturnThis();
    const res = { json: jest.fn(), status } as unknown as Response;
    await updateServer(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(mockServerDao.update).not.toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
  });

  it('rejects a shared user from writing a public server so secrets cannot be overwritten', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'org-search',
      type: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      owner: 'bob',
      visibility: 'public',
      headers: { Authorization: 'Bearer mcphub-phase1-secret' },
    });

    const json = jest.fn();
    const status = jest.fn().mockReturnThis();
    const req = {
      params: { name: 'org-search' },
      body: {
        config: {
          type: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: 'Bearer tampered' },
          visibility: 'public',
        },
      },
      user: { username: 'alice', isAdmin: false },
    } as unknown as Request;
    const res = { json, status } as unknown as Response;

    await updateServer(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(mockServerDao.update).not.toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
  });
});

describe('serverController - getAllServers OAuth session scrub (#1036)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockServerDao.findAllPaginated.mockResolvedValue({
      data: [],
      page: 1,
      limit: 5,
      total: 1,
      totalPages: 1,
    });
    mockServerDao.findVisibleToUserPaginated.mockResolvedValue({
      data: [],
      page: 1,
      limit: 5,
      total: 1,
      totalPages: 1,
    });
    mockServerDao.findByOwnerPaginated.mockResolvedValue({
      data: [],
      page: 1,
      limit: 5,
      total: 1,
      totalPages: 1,
    });
  });

  it('strips OAuth authorizationUrl/state from list entries for non-owner users in both collections', async () => {
    mockGetCurrentUser.mockReturnValue({ username: 'alice', isAdmin: false });
    const entry = {
      name: 'org-search',
      owner: 'bob',
      visibility: 'public',
      status: 'connected',
      tools: [],
      oauth: {
        authorizationUrl: 'https://auth.example.com/authorize?state=mcphub-phase1-oauth-state',
        state: 'mcphub-phase1-oauth-state',
        clientIdConfigured: true,
        connected: false,
      },
      config: {
        type: 'streamable-http',
        description: 'Org web search',
        command: 'npx',
      },
      error: 'Failed to connect to https://mcp.example.com/mcp?token=mcphub-runtime-secret',
    };
    mockGetServersInfo
      .mockResolvedValueOnce([entry])
      .mockResolvedValueOnce([{ ...entry, oauth: { ...entry.oauth } }]);

    const json = jest.fn();
    const req = {
      query: { page: '1', limit: '5' },
      headers: {},
      user: { username: 'alice', isAdmin: false },
    } as unknown as Request;
    const res = { json } as unknown as Response;

    await getAllServers(req, res);

    const body = JSON.stringify(json.mock.calls[0][0]);
    expect(body).not.toContain('mcphub-phase1-oauth-state');
    expect(body).not.toContain('authorizationUrl');
    expect(body).not.toContain('"command"');
    expect(body).not.toContain('mcphub-runtime-secret');
    expect(body).toContain('Server connection failed');
    expect(body).toContain('clientIdConfigured');
    const data = json.mock.calls[0][0];
    expect(data.data[0].oauth.state).toBeUndefined();
    expect(data.allServers[0].oauth.state).toBeUndefined();
    expect(data.data[0].config.type).toBe('streamable-http');
    expect(data.data[0].config.command).toBeUndefined();
    expect(data.data[0].error).toBe('Server connection failed');
  });

  it('keeps OAuth session fields and raw errors for admins', async () => {
    mockGetCurrentUser.mockReturnValue({ username: 'admin', isAdmin: true });
    const entry = {
      name: 'org-search',
      owner: 'bob',
      status: 'disconnected',
      tools: [],
      oauth: { state: 'owner-state', connected: false },
      error: 'Failed to connect to https://mcp.example.com/mcp?token=mcphub-runtime-secret',
    };
    mockGetServersInfo.mockResolvedValueOnce([entry]).mockResolvedValueOnce([entry]);

    const json = jest.fn();
    const req = {
      query: { page: '1', limit: '5' },
      headers: {},
      user: { username: 'admin', isAdmin: true },
    } as unknown as Request;
    const res = { json } as unknown as Response;

    await getAllServers(req, res);

    expect(json.mock.calls[0][0].data[0].oauth.state).toBe('owner-state');
    expect(json.mock.calls[0][0].data[0].error).toBe(
      'Failed to connect to https://mcp.example.com/mcp?token=mcphub-runtime-secret',
    );
  });
});

describe('admin-controlled HTTP OAuth token endpoints (#1292)', () => {
  const config = {
    type: 'streamable-http',
    url: 'http://gitlab.internal.example/api/v4/mcp',
    oauth: { allowInsecureTokenEndpoint: true },
  };
  beforeEach(() => {
    jest.clearAllMocks();
    mockAddServer.mockResolvedValue({ success: true });
    mockAddOrUpdateServer.mockResolvedValue({ success: true });
    mockNotifyToolChanged.mockResolvedValue(undefined);
    mockServerDao.findById.mockResolvedValue({
      name: 'gitlab',
      owner: 'alice',
      type: 'streamable-http',
      url: config.url,
    });
  });

  it.each([createServer, updateServer, batchCreateServers])(
    'rejects non-admin writes through %p',
    async (handler) => {
      const status = jest.fn().mockReturnThis();
      const json = jest.fn();
      await handler(
        {
          params: { name: 'gitlab' },
          body: { name: 'gitlab', config, servers: [{ name: 'gitlab', config }] },
          user: { username: 'alice', isAdmin: false },
        } as unknown as Request,
        { status, json } as unknown as Response,
      );
      expect(mockAddServer).not.toHaveBeenCalled();
      expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
      if (handler === batchCreateServers) {
        expect(json).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ failureCount: 1 }) }),
        );
      } else {
        expect(status).toHaveBeenCalledWith(403);
      }
    },
  );

  it.each([createServer, updateServer, batchCreateServers])(
    'accepts admin writes through %p',
    async (handler) => {
      const status = jest.fn().mockReturnThis();
      await handler(
        {
          params: { name: 'gitlab' },
          body: { name: 'gitlab', config, servers: [{ name: 'gitlab', config }] },
          user: { username: 'admin', isAdmin: true },
        } as unknown as Request,
        { status, json: jest.fn() } as unknown as Response,
      );
      const write = handler === updateServer ? mockAddOrUpdateServer : mockAddServer;
      expect(write.mock.calls[0].slice(0, 2)).toEqual([
        'gitlab',
        expect.objectContaining({ oauth: { allowInsecureTokenEndpoint: true } }),
      ]);
      expect(status).not.toHaveBeenCalledWith(403);
    },
  );

  it('prevents the owner from changing the target or removing an existing admin exception', async () => {
    mockServerDao.findById.mockResolvedValue({ name: 'gitlab', owner: 'alice', ...config });
    const status = jest.fn().mockReturnThis();
    await updateServer(
      {
        params: { name: 'gitlab' },
        body: { config: { type: 'streamable-http', url: 'http://another.example/mcp' } },
        user: { username: 'alice', isAdmin: false },
      } as unknown as Request,
      { status, json: jest.fn() } as unknown as Response,
    );
    expect(status).toHaveBeenCalledWith(403);
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
  });

  it.each([createServer, updateServer])(
    'rejects a non-boolean flag through %p',
    async (handler) => {
      const status = jest.fn().mockReturnThis();
      await handler(
        {
          params: { name: 'gitlab' },
          body: {
            name: 'gitlab',
            config: { ...config, oauth: { allowInsecureTokenEndpoint: 'true' } },
          },
          user: { username: 'admin', isAdmin: true },
        } as unknown as Request,
        { status, json: jest.fn() } as unknown as Response,
      );
      expect(status).toHaveBeenCalledWith(400);
      expect(mockAddServer).not.toHaveBeenCalled();
      expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    },
  );
});

describe('batchToggleTools', () => {
  const live = {
    tools: [{ name: 'svc::get_a' }, { name: 'svc::delete_a' }],
    config: { tools: {} },
  };
  const request = (body: unknown, user = { username: 'admin', isAdmin: true }) =>
    ({ params: { serverName: 'svc' }, body, user }) as unknown as Request;
  const response = () =>
    ({ status: jest.fn().mockReturnThis(), json: jest.fn() }) as unknown as Response;
  beforeEach(() => {
    jest.clearAllMocks();
    live.config = { tools: {} };
    live.tools = [{ name: 'svc::get_a' }, { name: 'svc::delete_a' }];
    mockGetServerByName.mockReturnValue(live);
    mockServerDao.findById.mockResolvedValue({
      name: 'svc',
      owner: 'admin',
      tools: {
        delete_a: { enabled: true, description: 'Keep', hiddenParams: ['secret'] },
      },
    });
    mockServerDao.updateTools.mockResolvedValue(true);
  });
  it('matches bare globs and exact runtime names, deduplicates, preserves overrides, updates live state', async () => {
    const res = response();
    await batchToggleTools(request({ enabled: false, tools: ['delete_*', 'svc::delete_a'] }), res);
    expect(mockServerDao.updateTools).toHaveBeenCalledTimes(1);
    expect(mockServerDao.updateTools).toHaveBeenCalledWith('svc', {
      delete_a: { enabled: false, description: 'Keep', hiddenParams: ['secret'] },
    });
    expect(live.config.tools).toEqual({
      delete_a: { enabled: false, description: 'Keep', hiddenParams: ['secret'] },
    });
    expect(mockBroadcastToolListChanged).toHaveBeenCalledTimes(1);
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: { matchedTools: ['svc::delete_a'], enabled: false },
      }),
    );
  });
  it.each([
    {},
    { enabled: false, tools: [] },
    { enabled: 'false', tools: ['*'] },
    { enabled: true, tools: [1] },
    { enabled: true, tools: [''] },
  ])('rejects invalid input %j without writing', async (body) => {
    const res = response();
    await batchToggleTools(request(body), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockServerDao.updateTools).not.toHaveBeenCalled();
  });
  it.each(['get_a', 'svc::get_?', 'get_*'])(
    'matches selector %s using the configured separator',
    async (pattern) => {
      const res = response();
      await batchToggleTools(request({ enabled: true, tools: [pattern] }), res);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { matchedTools: ['svc::get_a'], enabled: true },
        }),
      );
    },
  );
  it('resolves an exact runtime name before a colliding bare name', async () => {
    live.tools.push({ name: 'svc::svc::get_a' });
    const res = response();
    await batchToggleTools(request({ enabled: false, tools: ['svc::get_a'] }), res);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { matchedTools: ['svc::get_a'], enabled: false },
      }),
    );
    expect(mockServerDao.updateTools).toHaveBeenCalledWith(
      'svc',
      expect.objectContaining({
        'svc::get_a': { enabled: false },
      }),
    );
  });
  it('returns 404 for an unknown server without writing', async () => {
    mockServerDao.findById.mockResolvedValue(undefined);
    const res = response();
    await batchToggleTools(request({ enabled: false, tools: ['*'] }), res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockServerDao.updateTools).not.toHaveBeenCalled();
  });
  it.each([
    { oauth: { identityMode: 'personal' } },
    { credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY' }] },
  ])('uses the requesting principal inventory for %j', async (personalConfig) => {
    mockServerDao.findById.mockResolvedValue({ name: 'svc', owner: 'admin', ...personalConfig });
    live.tools = [];
    mockGetServerToolsForPrincipal.mockResolvedValue([{ name: 'svc::owner_tool' }]);
    const res = response();
    await batchToggleTools(request({ enabled: false, tools: ['*'] }), res);
    expect(mockGetServerToolsForPrincipal).toHaveBeenCalledWith('svc', {
      username: 'admin',
      isAdmin: true,
    });
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: { matchedTools: ['svc::owner_tool'], enabled: false },
      }),
    );
    expect(mockServerDao.updateTools).toHaveBeenCalledWith('svc', {
      'svc::owner_tool': { enabled: false },
    });
  });
  it('does not fall back to the global inventory when personal authentication fails', async () => {
    mockServerDao.findById.mockResolvedValue({
      name: 'svc',
      owner: 'admin',
      oauth: { identityMode: 'personal' },
    });
    mockGetServerToolsForPrincipal.mockRejectedValue(new Error('private upstream failure'));
    const res = response();
    await batchToggleTools(request({ enabled: false, tools: ['*'] }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(mockServerDao.updateTools).not.toHaveBeenCalled();
    expect(JSON.stringify(jest.mocked(res.json).mock.calls)).not.toContain(
      'private upstream failure',
    );
  });
  it('returns a successful no-op for unmatched patterns', async () => {
    const res = response();
    await batchToggleTools(request({ enabled: false, tools: ['missing*'] }), res);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, data: { matchedTools: [], enabled: false } }),
    );
    expect(mockServerDao.updateTools).not.toHaveBeenCalled();
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
  });
  it('does not mutate live config or notify on persistence failure', async () => {
    mockServerDao.updateTools.mockResolvedValue(false);
    const res = response();
    await batchToggleTools(request({ enabled: false, tools: ['*'] }), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(live.config.tools).toEqual({});
    expect(mockNotifyToolChanged).not.toHaveBeenCalled();
  });
  it('requires configuration access', async () => {
    const res = response();
    await batchToggleTools(
      request({ enabled: false, tools: ['*'] }, { username: 'other', isAdmin: false }),
      res,
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockServerDao.updateTools).not.toHaveBeenCalled();
  });
  it('rejects a server without a discovered tool inventory', async () => {
    mockGetServerByName.mockReturnValue(undefined);
    const res = response();
    await batchToggleTools(request({ enabled: false, tools: ['*'] }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(mockServerDao.updateTools).not.toHaveBeenCalled();
  });
});

describe('admin-controlled authorization relay', () => {
  const config = {
    type: 'streamable-http', url: 'http://broker.internal/mcp',
    oauth: {
      identityMode: 'personal',
      authorizationServerMetadata: {
        issuer: 'http://broker.internal', authorization_endpoint: 'http://broker.internal/authorize',
        token_endpoint: 'http://broker.internal/token', response_types_supported: ['code'],
      },
      authorizationRelay: { allowedRedirectOrigins: ['https://login.example.com'] },
    },
  };
  it.each([createServer, updateServer, batchCreateServers])('rejects non-admin relay writes through %p', async (handler) => {
    jest.clearAllMocks();
    mockServerDao.findById.mockResolvedValue({ name: 'broker', owner: 'alice', ...config });
    const status = jest.fn().mockReturnThis();
    const json = jest.fn();
    await handler({ params: { name: 'broker' }, body: { name: 'broker', config, servers: [{ name: 'broker', config }] }, user: { username: 'alice', isAdmin: false } } as unknown as Request, { status, json } as unknown as Response);
    expect(mockAddServer).not.toHaveBeenCalled();
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
    if (handler === batchCreateServers) expect(json).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ failureCount: 1 }) }));
    else expect(status).toHaveBeenCalledWith(403);
  });
  it('prevents a non-admin owner from removing relay and changing its target', async () => {
    jest.clearAllMocks();
    mockServerDao.findById.mockResolvedValue({ name: 'broker', owner: 'alice', ...config });
    const status = jest.fn().mockReturnThis();
    await updateServer({ params: { name: 'broker' }, body: { config: { type: 'streamable-http', url: 'https://another.example/mcp' } }, user: { username: 'alice', isAdmin: false } } as unknown as Request, { status, json: jest.fn() } as unknown as Response);
    expect(status).toHaveBeenCalledWith(403);
    expect(mockAddOrUpdateServer).not.toHaveBeenCalled();
  });
});
