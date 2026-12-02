import { rateLimit } from 'express-rate-limit';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import type { IUser, ServerConfig } from '../../src/types/index.js';

let users: IUser[] = [];
let servers: (ServerConfig & { name: string })[] = [];

const mockDisconnectStdioServersForUser = jest.fn();
const mockAddServer = jest.fn(async (name: string, config: ServerConfig) => {
  servers.push({ ...config, name });
  return { success: true };
});
const mockAddOrUpdateServer = jest.fn(async (name: string, config: ServerConfig) => {
  const index = servers.findIndex((s) => s.name === name);
  if (index >= 0) {
    servers[index] = { ...config, name };
  } else {
    servers.push({ ...config, name });
  }
  return { success: true };
});

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findAll: async () => users,
    findByUsername: async (username: string) => users.find((u) => u.username === username) ?? null,
    update: async (username: string, data: Partial<IUser>) => {
      const user = users.find((u) => u.username === username);
      return user ? Object.assign(user, data) : null;
    },
    delete: async (username: string) => {
      users = users.filter((u) => u.username !== username);
      return true;
    },
    createWithHashedPassword: async (
      username: string,
      password: string,
      isAdmin = false,
      email?: string,
      ssoUserId?: string,
      allowStdioInstall = false,
    ) => {
      const user: IUser = {
        username,
        password: await bcrypt.hash(password, 4),
        isAdmin,
        allowStdioInstall,
        disabled: false,
        email,
        ssoUserId,
      };
      users.push(user);
      return user;
    },
  }),
  getServerDao: () => ({
    findAll: async () => servers,
    findById: async (name: string) => servers.find((s) => s.name === name) ?? null,
    update: async (name: string, data: Partial<ServerConfig>) => {
      const target = servers.find((s) => s.name === name);
      return target ? Object.assign(target, data) : null;
    },
  }),
  getBearerKeyDao: () => ({ findEnabled: async () => [], deleteByOwner: async () => 0 }),
  getSystemConfigDao: () => ({ get: async () => ({ routing: { skipAuth: false } }) }),
  getGroupDao: () => ({ findAll: async () => [] }),
  getOAuthApprovalDao: () => ({ deleteByUsername: async () => undefined }),
  getPasskeyDao: () => ({ deleteByUsername: async () => undefined }),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getUserDao: () => ({
    findAll: async () => users,
    findByUsername: async (username: string) => users.find((u) => u.username === username) ?? null,
  }),
  getServerDao: () => ({
    findAll: async () => servers,
    findById: async (name: string) => servers.find((s) => s.name === name) ?? null,
  }),
  getGroupDao: () => ({ findAll: async () => [] }),
  getSystemConfigDao: () => ({ get: async () => ({ routing: { skipAuth: false } }) }),
  getUserConfigDao: () => ({ getAll: async () => ({}) }),
  getOAuthClientDao: () => ({ findAll: async () => [] }),
  getOAuthTokenDao: () => ({ findAll: async () => [] }),
  getBearerKeyDao: () => ({ findAll: async () => [] }),
}));

jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: async () => ({ enabled: false }),
}));
jest.mock('../../src/services/betterAuthSession.js', () => ({
  resolveBetterAuthUser: async () => null,
}));
jest.mock('../../src/services/forwardAuthService.js', () => ({
  authenticateForwardAuthToken: async () => ({ status: 'unhandled' }),
}));
jest.mock('../../src/services/services.js', () => ({
  getDataService: () => ({
    getPermissions: (u: IUser) => (u?.isAdmin ? ['*', 'x'] : ['']),
    filterData: (items: any[], u?: IUser) =>
      u?.isAdmin ? items : items.filter((item) => item.owner === u?.username),
  }),
}));
jest.mock('../../src/services/mcpService.js', () => ({
  addServer: (name: string, config: ServerConfig) => mockAddServer(name, config),
  addOrUpdateServer: (name: string, config: ServerConfig) => mockAddOrUpdateServer(name, config),
  disconnectStdioServersForUser: (username: string) => mockDisconnectStdioServersForUser(username),
  getServersInfo: async () => [],
  getServerByName: () => undefined,
  updateServerInfoVisibility: jest.fn(),
  broadcastToolListChanged: jest.fn(),
  notifyToolChanged: jest.fn().mockResolvedValue(undefined),
  reconnectServer: jest.fn(),
}));
jest.mock('../../src/services/credentialBindingService.js', () => ({
  deleteCredentialBindings: jest.fn(),
}));
jest.mock('../../src/services/oauthClientRegistration.js', () => ({
  clearDynamicClientRegistration: jest.fn(),
}));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));
jest.mock('../../src/services/smartRoutingService.js', () => ({
  initSmartRoutingService: jest.fn(),
  getSmartRoutingTools: jest.fn(),
  handleSearchToolsRequest: jest.fn(),
  handleDescribeToolRequest: jest.fn(),
  isSmartRoutingGroup: jest.fn(() => false),
}));

import { auth } from '../../src/middlewares/auth.js';
import { getCurrentUser } from '../../src/controllers/authController.js';
import { getUsers, updateExistingUser } from '../../src/controllers/userController.js';
import {
  createServer,
  getServerConfig,
  updateServer,
} from '../../src/controllers/serverController.js';
import { signDashboardToken } from '../../src/utils/userSession.js';

describe('per-user allowStdioInstall integration flow', () => {
  const buildApp = () => {
    const app = express();
    app.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).t = (key: string) => key;
      next();
    });
    app.get('/api/auth/user', auth, getCurrentUser);
    app.get('/api/users', auth, getUsers);
    app.put('/api/users/:username', auth, updateExistingUser);
    app.post('/api/servers', auth, createServer);
    app.get('/api/servers/:name', auth, getServerConfig);
    app.put('/api/servers/:name', auth, updateServer);
    return app;
  };

  let adminToken: string;
  let aliceToken: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    const adminPassword = await bcrypt.hash('AdminPass1!', 4);
    const alicePassword = await bcrypt.hash('AlicePass1!', 4);
    const bobPassword = await bcrypt.hash('BobPass1!', 4);
    users = [
      { username: 'admin', password: adminPassword, isAdmin: true, allowStdioInstall: false },
      { username: 'alice', password: alicePassword, isAdmin: false, allowStdioInstall: false },
      { username: 'bob', password: bobPassword, isAdmin: false, allowStdioInstall: false },
    ];
    servers = [
      {
        name: 'bob-secret',
        owner: 'bob',
        type: 'streamable-http',
        url: 'https://bob.example/mcp',
        env: { BOB_SECRET: 'top-secret' },
      },
    ];
    adminToken = signDashboardToken(users[0]);
    aliceToken = signDashboardToken(users[1]);
  });

  it('grants stdio install without admin visibility, takes effect on existing JWTs, and revokes cleanly', async () => {
    const app = buildApp();

    // 1. Initially alice cannot create a stdio server
    const deniedBefore = await request(app)
      .post('/api/servers')
      .set('x-auth-token', aliceToken)
      .send({
        name: 'alice-local',
        config: { type: 'stdio', command: 'node', args: ['server.js'] },
      });
    expect(deniedBefore.status).toBe(403);

    // 2. Admin grants allowStdioInstall to alice
    const grantRes = await request(app)
      .put('/api/users/alice')
      .set('x-auth-token', adminToken)
      .send({ allowStdioInstall: true });
    expect(grantRes.status).toBe(200);
    expect(grantRes.body.data.allowStdioInstall).toBe(true);
    expect(grantRes.body.data.isAdmin).toBe(false);

    // 3. Existing JWT immediately reflects live allowStdioInstall without re-login
    const meRes = await request(app).get('/api/auth/user').set('x-auth-token', aliceToken);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user).toMatchObject({
      username: 'alice',
      isAdmin: false,
      allowStdioInstall: true,
    });

    // 4. Alice can create and update her own stdio server
    const createRes = await request(app)
      .post('/api/servers')
      .set('x-auth-token', aliceToken)
      .send({
        name: 'alice-local',
        config: { type: 'stdio', command: 'node', args: ['server.js'] },
      });
    expect(createRes.status).toBe(200);
    expect(servers.find((s) => s.name === 'alice-local')?.owner).toBe('alice');

    const updateRes = await request(app)
      .put('/api/servers/alice-local')
      .set('x-auth-token', aliceToken)
      .send({
        config: { type: 'stdio', command: 'node', args: ['v2.js'] },
      });
    expect(updateRes.status).toBe(200);

    // 5. Alice STILL does not have admin visibility or admin-only config privileges
    const usersRes = await request(app).get('/api/users').set('x-auth-token', aliceToken);
    expect(usersRes.status).toBe(403);

    const bobServerRes = await request(app)
      .get('/api/servers/bob-secret')
      .set('x-auth-token', aliceToken);
    expect(bobServerRes.status).toBe(403);

    const adminOnlyRes = await request(app)
      .post('/api/servers')
      .set('x-auth-token', aliceToken)
      .send({
        name: 'alice-passthrough',
        config: {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          passthroughHeaders: ['X-Secret'],
        },
      });
    expect(adminOnlyRes.status).toBe(403);

    // 6. Admin revokes allowStdioInstall -> disconnects running stdio servers & blocks edits
    const revokeRes = await request(app)
      .put('/api/users/alice')
      .set('x-auth-token', adminToken)
      .send({ allowStdioInstall: false });
    expect(revokeRes.status).toBe(200);
    expect(mockDisconnectStdioServersForUser).toHaveBeenCalledWith('alice');

    const deniedAfter = await request(app)
      .put('/api/servers/alice-local')
      .set('x-auth-token', aliceToken)
      .send({
        config: { type: 'stdio', command: 'node', args: ['v3.js'] },
      });
    expect(deniedAfter.status).toBe(403);
  });
});
