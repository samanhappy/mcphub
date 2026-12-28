import express from 'express';
import request from 'supertest';
import type { DataSource, QueryRunner } from 'typeorm';

const recordedAudits: any[] = [];
let failNextAuditInsert = false;
let replicaModeFlag = false;
let dbInitializedFlag = false;
let currentRunner: any = null;

const mockSetCachedSystemConfig = jest.fn();
const mockRequestFullResync = jest.fn(async () => undefined);
const mockNotifyToolChanged = jest.fn(async () => undefined);
const mockBroadcastToolListChanged = jest.fn();
const mockBroadcastPromptListChanged = jest.fn();
const mockBroadcastResourceListChanged = jest.fn();
const mockSyncToolEmbedding = jest.fn();
const mockReconnectServer = jest.fn(async () => undefined);
const mockWaitForServerConnect = jest.fn(async () => true);
let mockRuntimeError: string | null = null;
const mockAddServer = jest.fn(async (name: string) => ({ success: true, message: `added ${name}` }));
const mockAddOrUpdateServer = jest.fn(async () => ({ success: true, message: 'updated' }));
const mockRemoveServer = jest.fn(async () => ({ success: true, message: 'removed' }));
const mockToggleServerStatus = jest.fn(async (_name: string, enabled: boolean) => ({
  success: true,
  message: `toggled ${enabled}`,
}));
const mockImportTemplate = jest.fn();

const serverStore = new Map<string, any>();
const groupStore = new Map<string, any>();
const keyStore = new Map<string, any>();
const userStore = new Map<string, any>();
let systemConfigStore: any = { routing: {}, audit: { retentionDays: 365 } };

const makeServerDao = () => ({
  findAll: jest.fn(async () => [...serverStore.values()]),
  findById: jest.fn(async (name: string) => serverStore.get(name) ?? null),
  exists: jest.fn(async (name: string) => serverStore.has(name)),
  create: jest.fn(async (srv: any) => {
    serverStore.set(srv.name, srv);
    return srv;
  }),
  update: jest.fn(async (name: string, patch: any) => {
    const existing = serverStore.get(name);
    if (!existing) return null;
    const updated = { ...existing, ...patch };
    serverStore.set(name, updated);
    return updated;
  }),
  updateTools: jest.fn(async (name: string, tools: any) => {
    const existing = serverStore.get(name);
    if (!existing) return false;
    serverStore.set(name, { ...existing, tools });
    return true;
  }),
  updatePrompts: jest.fn(async (name: string, prompts: any) => {
    const existing = serverStore.get(name);
    if (!existing) return false;
    serverStore.set(name, { ...existing, prompts });
    return true;
  }),
  updateResources: jest.fn(async (name: string, resources: any) => {
    const existing = serverStore.get(name);
    if (!existing) return false;
    serverStore.set(name, { ...existing, resources });
    return true;
  }),
  delete: jest.fn(async (name: string) => serverStore.delete(name)),
  rename: jest.fn(async (oldName: string, newName: string) => {
    const existing = serverStore.get(oldName);
    if (!existing) return false;
    serverStore.delete(oldName);
    serverStore.set(newName, { ...existing, name: newName });
    return true;
  }),
  setEnabled: jest.fn(async (name: string, enabled: boolean) => {
    const existing = serverStore.get(name);
    if (!existing) return false;
    serverStore.set(name, { ...existing, enabled });
    return true;
  }),
});

const makeGroupDao = () => ({
  findAll: jest.fn(async () => [...groupStore.values()]),
  findById: jest.fn(async (id: string) => groupStore.get(id) ?? null),
  findByName: jest.fn(async (name: string) =>
    [...groupStore.values()].find((g) => g.name === name) ?? null,
  ),
  create: jest.fn(async (g: any) => {
    groupStore.set(g.id, g);
    return g;
  }),
  update: jest.fn(async (id: string, patch: any) => {
    const existing = groupStore.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch };
    groupStore.set(id, updated);
    return updated;
  }),
  updateWithKeyScopes: jest.fn(async (id: string, patch: any) => {
    const existing = groupStore.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch };
    groupStore.set(id, updated);
    return updated;
  }),
  delete: jest.fn(async (id: string) => groupStore.delete(id)),
  updateServerName: jest.fn(async () => undefined),
});

const makeBearerKeyDao = () => ({
  findAll: jest.fn(async () => [...keyStore.values()]),
  findById: jest.fn(async (id: string) => keyStore.get(id) ?? null),
  findByOwner: jest.fn(async (owner: string) =>
    [...keyStore.values()].filter((k) => k.owner === owner),
  ),
  create: jest.fn(async (k: any) => {
    const row = { id: k.id ?? `key-${keyStore.size + 1}`, ...k };
    keyStore.set(row.id, row);
    return row;
  }),
  update: jest.fn(async (id: string, patch: any) => {
    const existing = keyStore.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch };
    keyStore.set(id, updated);
    return updated;
  }),
  delete: jest.fn(async (id: string) => keyStore.delete(id)),
  updateServerName: jest.fn(async () => undefined),
});

const makeUserDao = () => ({
  findAll: jest.fn(async () => [...userStore.values()]),
  findByUsername: jest.fn(async (username: string) => userStore.get(username) ?? null),
});

const makeSystemConfigDao = () => ({
  get: jest.fn(async () => structuredClone(systemConfigStore)),
  update: jest.fn(async (cfg: any) => {
    systemConfigStore = structuredClone(cfg);
    return systemConfigStore;
  }),
});

const makeAuditDao = () => ({
  create: jest.fn(async (event: any) => {
    if (failNextAuditInsert) {
      throw new Error('simulated audit insert failure');
    }
    const row = {
      id: String(recordedAudits.length + 1),
      occurredAt: new Date(),
      ...event,
    };
    recordedAudits.push(row);
    return row;
  }),
  findByCursor: jest.fn(async () => ({ data: recordedAudits, hasMore: false })),
  deleteOlderThan: jest.fn(async () => 0),
});

const daoBundle = {
  getServerDao: makeServerDao,
  getGroupDao: makeGroupDao,
  getBearerKeyDao: makeBearerKeyDao,
  getUserDao: makeUserDao,
  getSystemConfigDao: makeSystemConfigDao,
  getUserConfigDao: () => ({ getAll: jest.fn(async () => ({})) }),
  getOAuthClientDao: () => ({ findAll: jest.fn(async () => []) }),
  getOAuthTokenDao: () => ({ findAll: jest.fn(async () => []) }),
  getAuditDao: makeAuditDao,
  isAuditLoggingEnabled: () => true,
};

jest.mock('../../src/dao/DaoFactory.js', () => daoBundle);
jest.mock('../../src/dao/index.js', () => daoBundle);

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: () =>
    ({
      createQueryRunner: () => {
        currentRunner = makeFakeRunner();
        return currentRunner;
      },
    }) as unknown as DataSource,
  isDatabaseInitialized: () => dbInitializedFlag,
}));

jest.mock('../../src/utils/replicaMode.js', () => ({
  isReplicaMode: () => replicaModeFlag,
}));

jest.mock('../../src/services/replicaService.js', () => ({
  getConfigurationVersion: jest.fn(async () => '7'),
  replicaStatus: jest.fn(() => ({ nodeId: 'node-1', appliedVersion: 7, accepting: true })),
  markReplicaConfigurationDirty: jest.fn(),
}));

jest.mock('../../src/utils/systemConfigCache.js', () => ({
  getCachedSystemConfig: () => structuredClone(systemConfigStore),
  setCachedSystemConfig: (...args: any[]) => mockSetCachedSystemConfig(...args),
  isDatabaseModeEnabled: () => true,
}));

jest.mock('../../src/services/embeddingSyncScheduler.js', () => ({
  enqueueServerCleanup: jest.fn(async () => undefined),
  requestFullResync: (...args: any[]) => mockRequestFullResync(...args),
}));

jest.mock('../../src/services/credentialBindingService.js', () => ({
  copyCredentialBindings: jest.fn(async () => undefined),
  deleteCredentialBindings: jest.fn(async () => undefined),
}));

jest.mock('../../src/services/upstreamOAuthDisconnectService.js', () => ({
  disconnectUpstreamOAuth: jest.fn(async () => undefined),
}));

jest.mock('../../src/services/mcpService.js', () => ({
  getServersInfo: jest.fn(() => [...serverStore.values()].map((s) => ({ ...s, status: 'connected', tools: [], prompts: [], resources: [], config: s }))),
  getServerToolsForPrincipal: jest.fn(async () => []),
  addServer: (...args: any[]) => mockAddServer(...args),
  addOrUpdateServer: (...args: any[]) => mockAddOrUpdateServer(...args),
  removeServer: (...args: any[]) => mockRemoveServer(...args),
  closeServer: jest.fn(),
  startImportedServers: jest.fn(async () => undefined),
  getServerByName: jest.fn((name: string) => {
    const s = serverStore.get(name);
    if (!s) return undefined;
    return {
      name,
      status: mockRuntimeError ? 'disconnected' : 'connected',
      enabled: s.enabled ?? true,
      error: mockRuntimeError,
      tools: [
        {
          name: `${name}-toolA`,
          description: 'Tool A',
          inputSchema: {
            type: 'object',
            properties: {
              secretParam: { type: 'string' },
            },
            required: [],
          },
        },
      ],
      prompts: [{ name: `${name}-promptA`, description: 'Prompt A' }],
      resources: [{ uri: 'file:///a.txt', description: 'Res A' }],
      config: s,
    };
  }),
  notifyToolChanged: (...args: any[]) => mockNotifyToolChanged(...args),
  broadcastToolListChanged: () => mockBroadcastToolListChanged(),
  broadcastPromptListChanged: () => mockBroadcastPromptListChanged(),
  broadcastResourceListChanged: () => mockBroadcastResourceListChanged(),
  syncToolEmbedding: (...args: any[]) => mockSyncToolEmbedding(...args),
  toggleServerStatus: (...args: any[]) => mockToggleServerStatus(...args),
  reconnectServer: (...args: any[]) => mockReconnectServer(...args),
  waitForServerConnect: (...args: any[]) => mockWaitForServerConnect(...args),
  reinstallServer: jest.fn(async () => ({ success: true })),
  updateServerInfoVisibility: jest.fn(),
}));

jest.mock('../../src/services/templateService.js', () => ({
  exportTemplate: jest.fn(),
  exportGroupTemplate: jest.fn(),
  importTemplate: (...args: any[]) => mockImportTemplate(...args),
}));

jest.mock('../../src/services/services.js', () => ({
  getDataService: () => ({
    filterData: (items: any[]) => items,
  }),
}));

jest.mock('../../src/services/userContextService.js', () => ({
  UserContextService: {
    getInstance: () => ({
      getCurrentUser: () => ({ username: 'admin', isAdmin: true }),
    }),
  },
}));

jest.mock('../../src/services/userService.js', () => {
  const actual = jest.requireActual('../../src/services/userService.js');
  return {
    UserAdminConflict: actual.UserAdminConflict,
    checkReservedUsername: jest.fn(() => null),
    getUserCount: jest.fn(async () => userStore.size),
    getAdminCount: jest.fn(async () => [...userStore.values()].filter((u) => u.isAdmin).length),
    getAllUsers: jest.fn(async () => [...userStore.values()]),
    getUserByUsername: jest.fn(async (username: string) => userStore.get(username) ?? null),
    createNewUser: jest.fn(async (username: string, _password: string, isAdmin: boolean, email?: string) => {
      if (userStore.has(username)) return null;
      const u = { username, password: 'hashed-password', isAdmin, email };
      userStore.set(username, u);
      return u;
    }),
    updateUser: jest.fn(
      async (
        username: string,
        data: any,
        _actor?: any,
        options?: { onBeforeUpdate?: (before: any) => void },
      ) => {
        const existing = userStore.get(username);
        if (!existing) return null;
        const before = { ...existing };
        const updated = { ...existing, ...data };
        if (data.newPassword) delete updated.newPassword;
        userStore.set(username, updated);
        options?.onBeforeUpdate?.(before);
        return updated;
      },
    ),
    deleteUser: jest.fn(
      async (
        username: string,
        _actor?: any,
        options?: { onBeforeDelete?: (before: any) => void },
      ) => {
        const existing = userStore.get(username);
        const deleted = userStore.delete(username);
        if (deleted && existing) {
          options?.onBeforeDelete?.({ ...existing });
        }
        return deleted;
      },
    ),
  };
});

import { replicaConfiguration, replicaRequestContext } from '../../src/middlewares/replicaConfig.js';
import { databaseTransaction } from '../../src/db/transactionContext.js';
import {
  createBearerKey,
  deleteBearerKey,
  resetBearerKey,
  updateBearerKey,
} from '../../src/controllers/bearerKeyController.js';
import {
  createUser,
  deleteExistingUser,
  updateExistingUser,
} from '../../src/controllers/userController.js';
import {
  addServerToExistingGroup,
  batchCreateGroups,
  createNewGroup,
  deleteExistingGroup,
  removeServerFromExistingGroup,
  updateExistingGroup,
  updateGroupServersBatch,
  updateGroupServerTools,
} from '../../src/controllers/groupController.js';
import { importConfigTemplate } from '../../src/controllers/templateController.js';
import {
  batchCreateServers,
  batchToggleTools,
  createServer,
  deleteServer,
  resetPromptDescription,
  resetResourceDescription,
  resetToolDescription,
  togglePrompt,
  toggleResource,
  toggleServer,
  toggleTool,
  updatePromptDescription,
  updateResourceDescription,
  updateServer,
  updateServerStaging,
  updateSystemConfig,
  updateToolDescription,
  updateToolFileStaging,
  updateToolHiddenParams,
  updateToolResultCompression,
} from '../../src/controllers/serverController.js';

const makeFakeRunner = (): QueryRunner & {
  committed: boolean;
  rolledBack: boolean;
  released: boolean;
} => {
  let snapshot: {
    servers: Array<[string, any]>;
    groups: Array<[string, any]>;
    keys: Array<[string, any]>;
    users: Array<[string, any]>;
    systemConfig: any;
    audits: any[];
  } | null = null;

  const runner: any = {
    isTransactionActive: true,
    isReleased: false,
    committed: false,
    rolledBack: false,
    released: false,
    manager: { transaction: (work: () => Promise<unknown>) => work() },
    connect: jest.fn(async () => undefined),
    startTransaction: jest.fn(async () => {
      runner.isTransactionActive = true;
      snapshot = {
        servers: structuredClone([...serverStore.entries()]),
        groups: structuredClone([...groupStore.entries()]),
        keys: structuredClone([...keyStore.entries()]),
        users: structuredClone([...userStore.entries()]),
        systemConfig: structuredClone(systemConfigStore),
        audits: structuredClone(recordedAudits),
      };
    }),
    commitTransaction: jest.fn(async () => {
      runner.committed = true;
      runner.isTransactionActive = false;
      snapshot = null;
    }),
    rollbackTransaction: jest.fn(async () => {
      runner.rolledBack = true;
      runner.isTransactionActive = false;
      if (snapshot) {
        serverStore.clear();
        for (const [k, v] of snapshot.servers) serverStore.set(k, v);
        groupStore.clear();
        for (const [k, v] of snapshot.groups) groupStore.set(k, v);
        keyStore.clear();
        for (const [k, v] of snapshot.keys) keyStore.set(k, v);
        userStore.clear();
        for (const [k, v] of snapshot.users) userStore.set(k, v);
        systemConfigStore = structuredClone(snapshot.systemConfig);
        recordedAudits.splice(0, recordedAudits.length, ...snapshot.audits);
        snapshot = null;
      }
    }),
    release: jest.fn(async () => {
      runner.released = true;
      runner.isReleased = true;
    }),
    query: jest.fn(async () => [{ version: '7' }]),
  };
  return runner;
};

const buildRouterApp = (actor: { username: string; isAdmin: boolean; authVia?: string } = { username: 'admin', isAdmin: true, authVia: 'jwt' }) => {
  const app = express();
  app.use(express.json());
  app.use(replicaRequestContext);
  app.use((req, _res, next) => {
    (req as any).user = { username: actor.username, isAdmin: actor.isAdmin };
    (req as any).authVia = actor.authVia ?? 'jwt';
    next();
  });
  app.use('/api', replicaConfiguration);

  // Auth keys
  app.post('/api/auth/keys', createBearerKey);
  app.put('/api/auth/keys/:id', updateBearerKey);
  app.post('/api/auth/keys/:id/reset', resetBearerKey);
  app.delete('/api/auth/keys/:id', deleteBearerKey);

  // Users
  app.post('/api/users', createUser);
  app.put('/api/users/:username', updateExistingUser);
  app.delete('/api/users/:username', deleteExistingUser);

  // Groups
  app.post('/api/groups', createNewGroup);
  app.post('/api/groups/batch', batchCreateGroups);
  app.put('/api/groups/:id', updateExistingGroup);
  app.delete('/api/groups/:id', deleteExistingGroup);
  app.post('/api/groups/:id/servers', addServerToExistingGroup);
  app.delete('/api/groups/:id/servers/:serverName', removeServerFromExistingGroup);
  app.put('/api/groups/:id/servers/batch', updateGroupServersBatch);
  app.put('/api/groups/:id/server-configs/:serverName/tools', updateGroupServerTools);

  // Templates
  app.post('/api/templates/import', importConfigTemplate);

  // Servers & capabilities
  app.post('/api/servers', createServer);
  app.post('/api/servers/batch', batchCreateServers);
  app.put('/api/servers/:name', updateServer);
  app.delete('/api/servers/:name', deleteServer);
  app.post('/api/servers/:name/toggle', toggleServer);
  app.patch('/api/servers/:name/file-staging', updateToolFileStaging);
  app.patch('/api/servers/:name/staging', updateServerStaging);
  app.post('/api/servers/:serverName/tools/toggle', batchToggleTools);
  app.post('/api/servers/:serverName/tools/:toolName/toggle', toggleTool);
  app.put('/api/servers/:serverName/tools/:toolName/description', updateToolDescription);
  app.delete('/api/servers/:serverName/tools/:toolName/description', resetToolDescription);
  app.put('/api/servers/:serverName/tools/:toolName/hidden-params', updateToolHiddenParams);
  app.put('/api/servers/:serverName/tools/:toolName/result-compression', updateToolResultCompression);
  app.post('/api/servers/:serverName/prompts/:promptName/toggle', togglePrompt);
  app.put('/api/servers/:serverName/prompts/:promptName/description', updatePromptDescription);
  app.delete('/api/servers/:serverName/prompts/:promptName/description', resetPromptDescription);
  app.post('/api/servers/:serverName/resources/:resourceUri/toggle', toggleResource);
  app.put('/api/servers/:serverName/resources/:resourceUri/description', updateResourceDescription);
  app.delete('/api/servers/:serverName/resources/:resourceUri/description', resetResourceDescription);

  // System config
  app.put('/api/system-config', updateSystemConfig);

  return app;
};

describe('Audit trail route matrix, credential scrubbing, and transaction rollback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRuntimeError = null;
    recordedAudits.length = 0;
    failNextAuditInsert = false;
    replicaModeFlag = false;
    dbInitializedFlag = true;
    currentRunner = null;
    serverStore.clear();
    groupStore.clear();
    keyStore.clear();
    userStore.clear();
    systemConfigStore = { routing: {}, audit: { retentionDays: 365 } };

    // Seed baseline records
    userStore.set('admin', { username: 'admin', isAdmin: true });
    userStore.set('bob', { username: 'bob', isAdmin: false });
    userStore.set('ops-admin', { username: 'ops-admin', isAdmin: true });
    keyStore.set('k-1', { id: 'k-1', name: 'existing-key', kind: 'system', accessType: 'all', tokenPrefix: 'mcphub_1111' });
    keyStore.set('k-bob', { id: 'k-bob', name: 'bob-key', kind: 'user', owner: 'bob', accessType: 'all', tokenPrefix: 'mcphub_2222' });
    serverStore.set('srv1', {
      name: 'srv1',
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
      enabled: true,
      owner: 'admin',
      staging: { adapter: 'ssh' },
      tools: {
        'srv1-toolA': { enabled: true },
      },
      prompts: {},
      resources: {},
    });
    groupStore.set('grp-1', { id: 'grp-1', name: 'team-1', owner: 'admin', servers: [{ name: 'srv1', tools: 'all', prompts: 'all', resources: 'all' }] });
  });

  type MatrixCase = {
    label: string;
    method: 'post' | 'put' | 'patch' | 'delete';
    path: string;
    body?: any;
    expectedStatus: number;
    expectedAction?: string;
    expectedTargetType?: string;
    expectedEvents: number;
    actor?: { username: string; isAdmin: boolean };
    setup?: () => void;
  };

  const cases: MatrixCase[] = [
    // Bearer keys
    {
      label: 'create system bearer key',
      method: 'post',
      path: '/api/auth/keys',
      body: { name: 'ci-key', accessType: 'all' },
      expectedStatus: 201,
      expectedAction: 'key.create',
      expectedTargetType: 'bearer_key',
      expectedEvents: 1,
    },
    {
      label: 'update system bearer key',
      method: 'put',
      path: '/api/auth/keys/k-1',
      body: { enabled: false },
      expectedStatus: 200,
      expectedAction: 'key.update',
      expectedTargetType: 'bearer_key',
      expectedEvents: 1,
    },
    {
      label: 'reset own personal bearer key as non-admin',
      method: 'post',
      path: '/api/auth/keys/k-bob/reset',
      expectedStatus: 200,
      expectedAction: 'key.reset',
      expectedTargetType: 'bearer_key',
      expectedEvents: 1,
      actor: { username: 'bob', isAdmin: false },
    },
    {
      label: 'delete another user key forbidden writes 0 events',
      method: 'delete',
      path: '/api/auth/keys/k-1',
      expectedStatus: 403,
      expectedEvents: 0,
      actor: { username: 'bob', isAdmin: false },
    },
    {
      label: 'delete bearer key',
      method: 'delete',
      path: '/api/auth/keys/k-1',
      expectedStatus: 200,
      expectedAction: 'key.delete',
      expectedTargetType: 'bearer_key',
      expectedEvents: 1,
    },

    // Users (admin-role changes only)
    {
      label: 'create admin user records user.admin.grant',
      method: 'post',
      path: '/api/users',
      body: { username: 'new-admin', password: 'MyStr0ng!Pass123', isAdmin: true },
      expectedStatus: 201,
      expectedAction: 'user.admin.grant',
      expectedTargetType: 'user',
      expectedEvents: 1,
    },
    {
      label: 'create regular user records 0 events',
      method: 'post',
      path: '/api/users',
      body: { username: 'new-viewer', password: 'MyStr0ng!Pass123', isAdmin: false },
      expectedStatus: 201,
      expectedEvents: 0,
    },
    {
      label: 'promote user to admin records user.admin.grant',
      method: 'put',
      path: '/api/users/bob',
      body: { isAdmin: true },
      expectedStatus: 200,
      expectedAction: 'user.admin.grant',
      expectedTargetType: 'user',
      expectedEvents: 1,
    },
    {
      label: 'demote admin user records user.admin.revoke',
      method: 'put',
      path: '/api/users/ops-admin',
      body: { isAdmin: false },
      expectedStatus: 200,
      expectedAction: 'user.admin.revoke',
      expectedTargetType: 'user',
      expectedEvents: 1,
    },
    {
      label: 'update user email without admin change records 0 events',
      method: 'put',
      path: '/api/users/bob',
      body: { email: 'bob@example.com' },
      expectedStatus: 200,
      expectedEvents: 0,
    },
    {
      label: 'delete admin user records user.admin.revoke',
      method: 'delete',
      path: '/api/users/ops-admin',
      expectedStatus: 200,
      expectedAction: 'user.admin.revoke',
      expectedTargetType: 'user',
      expectedEvents: 1,
    },

    // Groups
    {
      label: 'create group',
      method: 'post',
      path: '/api/groups',
      body: { name: 'team-new', servers: ['srv1'] },
      expectedStatus: 201,
      expectedAction: 'group.create',
      expectedTargetType: 'group',
      expectedEvents: 1,
    },
    {
      label: 'batch create groups partial success 207 emits 1 event',
      method: 'post',
      path: '/api/groups/batch',
      body: {
        groups: [
          { name: 'batch-g1', servers: ['srv1'] },
          { name: 'team-1', servers: [] },
        ],
      },
      expectedStatus: 207,
      expectedAction: 'group.batch_create',
      expectedTargetType: 'group',
      expectedEvents: 1,
    },
    {
      label: 'update group',
      method: 'put',
      path: '/api/groups/grp-1',
      body: { description: 'Updated desc' },
      expectedStatus: 200,
      expectedAction: 'group.update',
      expectedTargetType: 'group',
      expectedEvents: 1,
    },
    {
      label: 'add server to group',
      method: 'post',
      path: '/api/groups/grp-1/servers',
      body: { serverName: 'srv2' },
      expectedStatus: 200,
      expectedAction: 'group.server.add',
      expectedTargetType: 'group',
      expectedEvents: 1,
      setup: () => {
        serverStore.set('srv2', { name: 'srv2', type: 'sse', url: 'https://example.com/sse', owner: 'admin' });
      },
    },
    {
      label: 'remove server from group',
      method: 'delete',
      path: '/api/groups/grp-1/servers/srv1',
      expectedStatus: 200,
      expectedAction: 'group.server.remove',
      expectedTargetType: 'group',
      expectedEvents: 1,
    },
    {
      label: 'batch update group servers',
      method: 'put',
      path: '/api/groups/grp-1/servers/batch',
      body: { servers: [{ name: 'srv1', alias: 's1' }] },
      expectedStatus: 200,
      expectedAction: 'group.servers.update',
      expectedTargetType: 'group',
      expectedEvents: 1,
    },
    {
      label: 'update group server tools',
      method: 'put',
      path: '/api/groups/grp-1/server-configs/srv1/tools',
      body: { tools: ['srv1-toolA'] },
      expectedStatus: 200,
      expectedAction: 'group.server.tools.update',
      expectedTargetType: 'group',
      expectedEvents: 1,
    },
    {
      label: 'delete group',
      method: 'delete',
      path: '/api/groups/grp-1',
      expectedStatus: 200,
      expectedAction: 'group.delete',
      expectedTargetType: 'group',
      expectedEvents: 1,
    },

    // Template import
    {
      label: 'template import success writes 1 event',
      method: 'post',
      path: '/api/templates/import',
      body: { version: '1.0', servers: {} },
      expectedStatus: 200,
      expectedAction: 'template.import',
      expectedTargetType: 'template',
      expectedEvents: 1,
      setup: () => {
        mockImportTemplate.mockResolvedValueOnce({
          success: true,
          serversCreated: 1,
          serversSkipped: 0,
          groupsCreated: 1,
          groupsSkipped: 0,
          requiredEnvVars: [],
          details: [],
        });
      },
    },
    {
      label: 'template import failure writes 0 events',
      method: 'post',
      path: '/api/templates/import',
      body: { version: '1.0', servers: {} },
      expectedStatus: 400,
      expectedEvents: 0,
      setup: () => {
        mockImportTemplate.mockResolvedValueOnce({
          success: false,
          serversCreated: 0,
          serversSkipped: 0,
          groupsCreated: 0,
          groupsSkipped: 0,
          requiredEnvVars: [],
          details: [],
        });
      },
    },

    // Servers & capabilities
    {
      label: 'create server',
      method: 'post',
      path: '/api/servers',
      body: {
        name: 'new-sse',
        config: {
          type: 'sse',
          url: 'https://example.com/sse',
          headers: { Authorization: 'Bearer super-secret-hdr' },
        },
      },
      expectedStatus: 200,
      expectedAction: 'server.create',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'batch create servers partial success 207 emits 1 event',
      method: 'post',
      path: '/api/servers/batch',
      body: {
        servers: [
          { name: 'batch-s1', config: { type: 'sse', url: 'https://example.com/s1' } },
          { name: 'bad server', config: { type: 'sse' } },
        ],
      },
      expectedStatus: 207,
      expectedAction: 'server.batch_create',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'update server',
      method: 'put',
      path: '/api/servers/srv1',
      body: {
        config: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
          description: 'updated',
        },
      },
      expectedStatus: 200,
      expectedAction: 'server.update',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'toggle server',
      method: 'post',
      path: '/api/servers/srv1/toggle',
      body: { enabled: false },
      expectedStatus: 200,
      expectedAction: 'server.toggle',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'update server tool file staging',
      method: 'patch',
      path: '/api/servers/srv1/file-staging',
      body: { tool: 'srv1-toolA', enabled: true, inputParams: ['path'] },
      expectedStatus: 200,
      expectedAction: 'server.tool.file_staging.update',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'update server staging',
      method: 'patch',
      path: '/api/servers/srv1/staging',
      body: { shared: true },
      expectedStatus: 200,
      expectedAction: 'server.staging.update',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'batch toggle tools',
      method: 'post',
      path: '/api/servers/srv1/tools/toggle',
      body: { enabled: false, tools: ['*'] },
      expectedStatus: 200,
      expectedAction: 'server.tools.toggle',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'toggle tool',
      method: 'post',
      path: '/api/servers/srv1/tools/srv1-toolA/toggle',
      body: { enabled: false },
      expectedStatus: 200,
      expectedAction: 'server.tool.toggle',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'update tool description',
      method: 'put',
      path: '/api/servers/srv1/tools/srv1-toolA/description',
      body: { description: 'custom desc' },
      expectedStatus: 200,
      expectedAction: 'server.tool.description.update',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'reset tool description',
      method: 'delete',
      path: '/api/servers/srv1/tools/srv1-toolA/description',
      expectedStatus: 200,
      expectedAction: 'server.tool.description.reset',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'update tool hidden params',
      method: 'put',
      path: '/api/servers/srv1/tools/srv1-toolA/hidden-params',
      body: { hiddenParams: ['secretParam'] },
      expectedStatus: 200,
      expectedAction: 'server.tool.hidden_params.update',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'update tool result compression',
      method: 'put',
      path: '/api/servers/srv1/tools/srv1-toolA/result-compression',
      body: { disableResultCompression: true },
      expectedStatus: 200,
      expectedAction: 'server.tool.result_compression.update',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'toggle prompt',
      method: 'post',
      path: '/api/servers/srv1/prompts/srv1-promptA/toggle',
      body: { enabled: false },
      expectedStatus: 200,
      expectedAction: 'server.prompt.toggle',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'update prompt description',
      method: 'put',
      path: '/api/servers/srv1/prompts/srv1-promptA/description',
      body: { description: 'custom prompt' },
      expectedStatus: 200,
      expectedAction: 'server.prompt.description.update',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'reset prompt description',
      method: 'delete',
      path: '/api/servers/srv1/prompts/srv1-promptA/description',
      expectedStatus: 200,
      expectedAction: 'server.prompt.description.reset',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'toggle resource',
      method: 'post',
      path: '/api/servers/srv1/resources/file%3A%2F%2F%2Fa.txt/toggle',
      body: { enabled: false },
      expectedStatus: 200,
      expectedAction: 'server.resource.toggle',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'update resource description',
      method: 'put',
      path: '/api/servers/srv1/resources/file%3A%2F%2F%2Fa.txt/description',
      body: { description: 'custom resource' },
      expectedStatus: 200,
      expectedAction: 'server.resource.description.update',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'reset resource description',
      method: 'delete',
      path: '/api/servers/srv1/resources/file%3A%2F%2F%2Fa.txt/description',
      expectedStatus: 200,
      expectedAction: 'server.resource.description.reset',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },
    {
      label: 'delete server',
      method: 'delete',
      path: '/api/servers/srv1',
      expectedStatus: 200,
      expectedAction: 'server.delete',
      expectedTargetType: 'server',
      expectedEvents: 1,
    },

    // System config
    {
      label: 'update system config audit retention',
      method: 'put',
      path: '/api/system-config',
      body: { audit: { retentionDays: 90 } },
      expectedStatus: 200,
      expectedAction: 'config.update',
      expectedTargetType: 'system_config',
      expectedEvents: 1,
    },
    {
      label: 'invalid audit retentionDays returns 400 and 0 events',
      method: 'put',
      path: '/api/system-config',
      body: { audit: { retentionDays: 0 } },
      expectedStatus: 400,
      expectedEvents: 0,
    },
    {
      label: 'non-admin system config update returns 403 and 0 events',
      method: 'put',
      path: '/api/system-config',
      body: { audit: { retentionDays: 90 } },
      expectedStatus: 403,
      expectedEvents: 0,
      actor: { username: 'bob', isAdmin: false },
    },
  ];

  it.each(cases)('$label', async (tc) => {
    tc.setup?.();
    const app = buildRouterApp(tc.actor);
    const req = request(app)[tc.method](tc.path);
    const res = tc.body !== undefined ? await req.send(tc.body) : await req;

    expect(res.status).toBe(tc.expectedStatus);
    expect(recordedAudits).toHaveLength(tc.expectedEvents);
    if (tc.expectedEvents === 1) {
      expect(recordedAudits[0].action).toBe(tc.expectedAction);
      expect(recordedAudits[0].targetType).toBe(tc.expectedTargetType);
    }
  });

  it('scrubs credentials, passwords, bearer tokens, and nested secret keys across all recorded audit events', async () => {
    const app = buildRouterApp();

    await request(app)
      .post('/api/servers')
      .send({
        name: 'secret-srv',
        config: {
          type: 'sse',
          url: 'https://example.com/sse',
          headers: { Authorization: 'Bearer TOP-SECRET-HEADER-VAL' },
          env: { MY_SECRET_API_KEY: 'sk-live-secret-val' },
        },
      })
      .expect(200);

    await request(app)
      .post('/api/users')
      .send({
        username: 'sec-admin',
        password: 'MyStr0ng!SecretPassword',
        isAdmin: true,
        email: 'sec@example.com',
      })
      .expect(201);

    const resetRes = await request(app).post('/api/auth/keys/k-1/reset').expect(200);
    const rotatedToken = resetRes.body.data.token as string;
    expect(rotatedToken).toMatch(/^mcphub_/);

    const serialized = JSON.stringify(recordedAudits);
    expect(serialized).not.toContain('TOP-SECRET-HEADER-VAL');
    expect(serialized).not.toContain('Authorization');
    expect(serialized).not.toContain('MY_SECRET_API_KEY');
    expect(serialized).not.toContain('sk-live-secret-val');
    expect(serialized).not.toContain('MyStr0ng!SecretPassword');
    expect(serialized).not.toContain('sec@example.com');
    expect(serialized).not.toContain(rotatedToken);
  });

  it.each([false, true])(
    'rolls back config and skips post-commit side effects when audit insert fails (replicaMode=%s)',
    async (isReplica) => {
      replicaModeFlag = isReplica;
      dbInitializedFlag = true;
      currentRunner = makeFakeRunner();
      failNextAuditInsert = true;

      const app = buildRouterApp();
      const res = await request(app)
        .put('/api/system-config')
        .set('If-Match', '"7"')
        .send({ audit: { retentionDays: 180 } });

      expect([500, 503]).toContain(res.status);
      expect(currentRunner.rolledBack).toBe(true);
      expect(currentRunner.committed).toBe(false);
      expect(mockSetCachedSystemConfig).not.toHaveBeenCalled();
      expect(systemConfigStore.audit.retentionDays).toBe(365);
      expect(recordedAudits).toHaveLength(0);
    },
  );

  it('wraps case-variant and trailing-slash routes in transactions and rolls back on failure', async () => {
    mockImportTemplate.mockResolvedValue({
      success: true,
      serversCreated: 1,
      serversSkipped: 0,
      groupsCreated: 0,
      groupsSkipped: 0,
      requiredEnvVars: [],
      details: [{ type: 'server', name: 'imported-a', action: 'created' }],
    });

    const app = buildRouterApp();
    await request(app)
      .post('/api/Templates/Import/')
      .send({ version: '1.0', servers: {} })
      .expect(200);
    expect(currentRunner.committed).toBe(true);
    expect(recordedAudits).toHaveLength(1);
    expect(recordedAudits[0].action).toBe('template.import');

    failNextAuditInsert = true;
    const failRes = await request(app)
      .put('/api/Servers/srv1')
      .send({ config: { type: 'stdio', command: 'npx', args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'], description: 'should-rollback' } });
    expect([500, 503]).toContain(failRes.status);
    expect(currentRunner.rolledBack).toBe(true);
    expect(serverStore.get('srv1')?.description).toBeUndefined();
    expect(recordedAudits).toHaveLength(1);
  });

  it('rolls back both config mutation and audit row if handler fails after recording audit', async () => {
    const app = buildRouterApp();
    app.put('/api/servers/:name/fail-after-audit', async (req, res) => {
      await getServerDaoForTest().update(req.params.name, { description: 'mutated-before-500' });
      const { recordAuditEvent: rec } = await import('../../src/services/auditService.js');
      await rec(req, {
        action: 'server.update',
        targetType: 'server',
        targetId: req.params.name,
        changedFields: ['description'],
      });
      res.status(500).json({ success: false, message: 'boom after audit' });
    });

    function getServerDaoForTest() {
      return daoBundle.getServerDao();
    }

    const res = await request(app).put('/api/servers/srv1/fail-after-audit').send({});
    expect(res.status).toBe(500);
    expect(currentRunner.rolledBack).toBe(true);
    expect(serverStore.get('srv1')?.description).toBeUndefined();
    expect(recordedAudits).toHaveLength(0);
  });

  it('hashes credentialed, relative, and data resourceUri values irreversibly in audit detail', async () => {
    const app = buildRouterApp();
    const sensitiveUri = encodeURIComponent(
      'https://alice:top-secret-pass@example.com/private/doc?sig=secret-sig&token=abc#secret-frag',
    );
    await request(app)
      .put(`/api/servers/srv1/resources/${sensitiveUri}/description`)
      .send({ description: 'desc' })
      .expect(200);

    expect(recordedAudits).toHaveLength(1);
    expect(recordedAudits[0].detail?.resourceUri).toMatch(/^sha256:[0-9a-f]{24}$/);
    const serialized = JSON.stringify(recordedAudits[0]);
    expect(serialized).not.toContain('top-secret-pass');
    expect(serialized).not.toContain('secret-sig');
    expect(serialized).not.toContain('secret-frag');
    expect(serialized).not.toContain('example.com');
  });

  it('skips audit events for no-op bearer key delete and failed server toggle', async () => {
    const app = buildRouterApp();

    // Concurrent delete where key vanished before delete executed
    keyStore.set('k-gone', { id: 'k-gone', name: 'gone-key', kind: 'system', accessType: 'all' });
    const mockDelete = jest.fn(async () => false);
    const origGetBearerKeyDao = daoBundle.getBearerKeyDao;
    daoBundle.getBearerKeyDao = () => ({
      ...origGetBearerKeyDao(),
      delete: mockDelete,
    });
    const delRes = await request(app).delete('/api/auth/keys/k-gone');
    daoBundle.getBearerKeyDao = origGetBearerKeyDao;
    expect(delRes.status).toBe(404);
    expect(recordedAudits).toHaveLength(0);

    mockToggleServerStatus.mockResolvedValueOnce({ success: false, message: 'Server not found' });
    const toggleRes = await request(app)
      .post('/api/servers/srv1/toggle')
      .send({ enabled: false });
    expect(toggleRes.status).toBe(404);
    expect(recordedAudits).toHaveLength(0);
  });

  it('records newly allowlisted server metadata fields while collapsing proxy subkeys', async () => {
    const app = buildRouterApp();

    await request(app)
      .put('/api/servers/srv1')
      .send({
        config: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
          tags: ['ops', 'prod'],
          repositoryUrl: 'https://github.com/example/repo',
          proxy: { url: 'http://proxy-user:proxy-secret@proxy.internal:8080' },
        },
      })
      .expect(200);

    expect(recordedAudits).toHaveLength(1);
    expect(recordedAudits[0].changedFields).toEqual(
      expect.arrayContaining(['tags', 'repositoryUrl', 'proxy']),
    );
    const serialized = JSON.stringify(recordedAudits[0]);
    expect(serialized).not.toContain('proxy-secret');
    expect(serialized).not.toContain('proxy-user');
    expect(serialized).not.toContain('proxy.url');
  });

  it('defers staging reconnect and broadcast until DB transaction commits and skips them on rollback', async () => {
    const app = buildRouterApp();

    // Rollback on audit failure must neither reconnect nor broadcast
    failNextAuditInsert = true;
    const toolFailRes = await request(app)
      .patch('/api/servers/srv1/file-staging')
      .send({ tool: 'srv1-toolA', enabled: true, inputParams: ['path'] });
    expect([500, 503]).toContain(toolFailRes.status);
    expect(currentRunner.rolledBack).toBe(true);
    expect(mockReconnectServer).not.toHaveBeenCalled();
    expect(mockBroadcastToolListChanged).not.toHaveBeenCalled();

    const serverFailRes = await request(app)
      .patch('/api/servers/srv1/staging')
      .send({ adapter: 'ssh' });
    expect([500, 503]).toContain(serverFailRes.status);
    expect(currentRunner.rolledBack).toBe(true);
    expect(mockReconnectServer).not.toHaveBeenCalled();
    expect(mockBroadcastToolListChanged).not.toHaveBeenCalled();

    // Successful commit runs reconnect and broadcast in after-commit hook
    failNextAuditInsert = false;
    await request(app)
      .patch('/api/servers/srv1/file-staging')
      .send({ tool: 'srv1-toolA', enabled: true, inputParams: ['path'] })
      .expect(200);
    expect(currentRunner.committed).toBe(true);
    expect(mockReconnectServer).toHaveBeenCalledWith('srv1');
    expect(mockBroadcastToolListChanged).toHaveBeenCalledTimes(1);

    mockReconnectServer.mockClear();
    mockBroadcastToolListChanged.mockClear();
    await request(app)
      .patch('/api/servers/srv1/staging')
      .send({ adapter: 'ssh' })
      .expect(200);
    expect(currentRunner.committed).toBe(true);
    expect(mockReconnectServer).toHaveBeenCalledWith('srv1');
    expect(mockBroadcastToolListChanged).toHaveBeenCalledTimes(1);
  });

  describe.each([
    {
      route: 'file-staging',
      payload: { tool: 'srv1-toolA', enabled: true, inputParams: ['path'] },
      saved: { tools: { 'srv1-toolA': { fileStaging: { enabled: true, inputParams: ['path'] } } } },
      action: 'server.tool.file_staging.update',
    },
    {
      route: 'staging',
      payload: { shared: true },
      saved: { staging: { shared: true, adapter: 'ssh' } },
      action: 'server.staging.update',
    },
  ])('PATCH $route after commit', ({ route, payload, saved, action }) => {
    it.each(['reconnect', 'startup', 'repeated startup', 'startup timeout'] as const)(
      'reports a %s failure while retaining the saved configuration and audit',
      async (failure) => {
        let restartState: unknown;
        mockReconnectServer.mockImplementationOnce(async () => {
          restartState = {
            committed: currentRunner.committed,
            released: currentRunner.released,
            transaction: databaseTransaction.getStore(),
          };
          if (failure === 'reconnect') throw new Error('offline');
        });
        const startupError = 'failed to start test process';
        if (failure === 'repeated startup') mockRuntimeError = startupError;
        if (failure === 'startup' || failure === 'repeated startup') {
          mockWaitForServerConnect.mockImplementationOnce(async () => {
            mockRuntimeError = startupError;
            return true;
          });
        } else if (failure === 'startup timeout') {
          mockWaitForServerConnect.mockResolvedValueOnce(false);
        }

        const response = await request(buildRouterApp())
          .patch(`/api/servers/srv1/${route}`)
          .send(payload)
          .expect(500);

        expect(response.body).toEqual({
          success: false,
          message:
            failure === 'reconnect'
              ? 'Saved, but the server could not be restarted with the new staging setting'
              : 'Saved, but the server did not start with the new staging setting',
        });
        expect(restartState).toEqual({
          committed: true,
          released: true,
          transaction: undefined,
        });
        expect(currentRunner.rolledBack).toBe(false);
        expect(serverStore.get('srv1')).toMatchObject(saved);
        expect(recordedAudits).toMatchObject([{ action, targetId: 'srv1' }]);
      },
    );
  });
});
