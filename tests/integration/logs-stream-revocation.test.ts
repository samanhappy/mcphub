import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { IUser, BearerKey } from '../../src/types/index.js';

let users: IUser[];
let systemKeys: BearerKey[];
let skipAuth: boolean;

jest.mock('../../src/dao/index.js', () => ({
  getUserDao: () => ({
    findAll: async () => users,
    findByUsername: async (username: string) => users.find((user) => user.username === username),
    update: async (username: string, data: Partial<IUser>) => {
      const user = users.find((entry) => entry.username === username);
      return user ? Object.assign(user, data) : null;
    },
    updatePassword: async (username: string, newPassword: string) => {
      const user = users.find((entry) => entry.username === username);
      if (!user) return false;
      user.password = await bcrypt.hash(newPassword, 4);
      return true;
    },
    delete: async (username: string) => {
      const before = users.length;
      users = users.filter((user) => user.username !== username);
      return users.length < before;
    },
  }),
  getBearerKeyDao: () => ({
    findEnabled: async () => systemKeys,
    deleteByOwner: async () => 0,
  }),
  getOAuthApprovalDao: () => ({ deleteByUsername: async () => undefined }),
  getPasskeyDao: () => ({ deleteByUsername: async () => undefined }),
  getExternalIdentityDao: () => ({ deleteByUsername: async () => undefined }),
  getUserGroupDao: () => ({ deleteMembershipsByUsername: async () => undefined }),
  getGroupDao: () => ({ findAll: async () => [], update: async () => null }),
  getServerDao: () => ({ findAll: async () => [], update: async () => null }),
  getSystemConfigDao: () => ({
    get: async () => ({ routing: { skipAuth, enableBearerAuth: true } }),
  }),
}));

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: () => ({
    get: async () => ({ routing: { skipAuth, enableBearerAuth: true } }),
  }),
}));

jest.mock('../../src/models/User.js', () => ({
  findUserByUsername: async (username: string) => users.find((user) => user.username === username),
  lookupUserByUsername: async (username: string) =>
    users.find((user) => user.username === username),
  verifyPassword: async (password: string, hashed: string) => bcrypt.compare(password, hashed),
  updateUserPassword: async (username: string, newPassword: string) => {
    const user = users.find((entry) => entry.username === username);
    if (!user) return false;
    user.password = await bcrypt.hash(newPassword, 4);
    return true;
  },
  createUser: async () => null,
}));

jest.mock('../../src/models/OAuth.js', () => ({
  revokeUserAuthorizationCodes: async () => undefined,
  revokeUserTokens: async () => 0,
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
  getDataService: () => ({ getPermissions: () => [] }),
}));

jest.mock('../../src/services/mcpService.js', () => ({
  updateServerInfoVisibility: jest.fn(),
  broadcastToolListChanged: jest.fn(),
}));

jest.mock('../../src/services/hostedSkillCatalog.js', () => ({
  removeUserFromSkillShares: () => false,
}));

jest.mock('../../src/services/auditService.js', () => ({
  extractSafeAuditErrorCode: () => undefined,
  recordLoginAuditEvent: async () => undefined,
  recordAuditEvent: async () => undefined,
}));

jest.mock('../../src/services/credentialBindingService.js', () => ({
  deleteCredentialBindings: jest.fn(),
}));

import { JWT_SECRET } from '../../src/config/jwt.js';
import { auth } from '../../src/middlewares/auth.js';
import { requireManagementPermission } from '../../src/middlewares/managementPermission.js';
import {
  streamLogs,
  getAllLogs,
  setLogStreamRevalidationIntervalMs,
} from '../../src/controllers/logController.js';
import { updateExistingUser, deleteExistingUser } from '../../src/controllers/userController.js';
import { changePassword } from '../../src/controllers/authController.js';
import { getUserSessionVersion, signDashboardToken } from '../../src/utils/userSession.js';
import logService from '../../src/services/logService.js';

interface SseConnection {
  chunks: string[];
  ended: Promise<void>;
  isEnded: () => boolean;
  close: () => void;
}

const openSseStream = (
  port: number,
  options: { token?: string; headers?: Record<string, string> } = {},
): Promise<SseConnection> =>
  new Promise((resolve, reject) => {
    const query = options.token ? `?token=${encodeURIComponent(options.token)}` : '';
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: `/api/logs/stream${query}`,
        method: 'GET',
        headers: options.headers,
      },
      (res) => {
        if (res.statusCode !== 200) {
          req.destroy();
          reject(new Error(`Expected status 200, received ${res.statusCode}`));
          return;
        }
        const chunks: string[] = [];
        let endedFlag = false;
        let resolveEnded!: () => void;
        const ended = new Promise<void>((r) => {
          resolveEnded = r;
        });
        const markEnded = () => {
          if (!endedFlag) {
            endedFlag = true;
            resolveEnded();
          }
        };

        let resolvedInitial = false;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          if (!resolvedInitial && chunk.includes('"type":"initial"')) {
            resolvedInitial = true;
            resolve({
              chunks,
              ended,
              isEnded: () => endedFlag,
              close: () => req.destroy(),
            });
          }
        });
        res.on('end', markEnded);
        res.on('close', markEnded);
      },
    );
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
        reject(err);
      }
    });
    req.end();
  });

const waitForEnd = async (stream: SseConnection, timeoutMs = 1500): Promise<boolean> => {
  await Promise.race([
    stream.ended,
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
  return stream.isEnded();
};

describe('GET /api/logs/stream revocation', () => {
  let app: express.Application;
  let server: http.Server;
  let port: number;
  let rootAdminToken: string;
  let targetAdminToken: string;

  beforeEach(async () => {
    users = [
      {
        username: 'root-admin',
        password: await bcrypt.hash('RootPass!1234', 4),
        isAdmin: true,
      },
      {
        username: 'target-admin',
        password: await bcrypt.hash('TargetPass!1234', 4),
        isAdmin: true,
        allowStdioInstall: true,
      },
    ];
    systemKeys = [];
    skipAuth = false;

    app = express();
    app.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).t = (key: string) => key;
      next();
    });

    const apiRouter = express.Router();
    apiRouter.use(auth);
    apiRouter.get('/logs', requireManagementPermission('diagnostics.read'), getAllLogs);
    apiRouter.get('/logs/stream', requireManagementPermission('diagnostics.read'), streamLogs);
    apiRouter.put('/users/:username', requireManagementPermission('user.manage'), updateExistingUser);
    apiRouter.delete(
      '/users/:username',
      requireManagementPermission('user.manage'),
      deleteExistingUser,
    );
    apiRouter.post('/auth/change-password', changePassword);
    app.use('/api', apiRouter);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;

    rootAdminToken = signDashboardToken(users[0]);
    targetAdminToken = signDashboardToken(users[1]);
  });

  afterEach(async () => {
    setLogStreamRevalidationIntervalMs(0);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('closes active SSE stream when an admin is demoted (even with allowStdioInstall) while keeping other admin streams open', async () => {
    const targetStream = await openSseStream(port, { token: targetAdminToken });
    const rootStream = await openSseStream(port, { token: rootAdminToken });

    try {
      const res = await request(app)
        .put('/api/users/target-admin')
        .set('x-auth-token', rootAdminToken)
        .send({ isAdmin: false });
      expect(res.status).toBe(200);

      expect(await waitForEnd(targetStream)).toBe(true);

      logService.emitStreamEvent({
        type: 'embedding-sync-progress',
        progress: {
          serverName: 'MARKER_AFTER_DEMOTE',
          current: 1,
          total: 1,
          status: 'completed',
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(targetStream.chunks.join('')).not.toContain('MARKER_AFTER_DEMOTE');
      expect(rootStream.isEnded()).toBe(false);
      expect(rootStream.chunks.join('')).toContain('MARKER_AFTER_DEMOTE');
    } finally {
      targetStream.close();
      rootStream.close();
    }
  });

  it('closes active SSE stream when an admin is suspended', async () => {
    const targetStream = await openSseStream(port, { token: targetAdminToken });

    try {
      const res = await request(app)
        .put('/api/users/target-admin')
        .set('x-auth-token', rootAdminToken)
        .send({ disabled: true });
      expect(res.status).toBe(200);

      expect(await waitForEnd(targetStream)).toBe(true);

      logService.emitStreamEvent({
        type: 'embedding-sync-progress',
        progress: {
          serverName: 'MARKER_AFTER_SUSPEND',
          current: 1,
          total: 1,
          status: 'completed',
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(targetStream.chunks.join('')).not.toContain('MARKER_AFTER_SUSPEND');
    } finally {
      targetStream.close();
    }
  });

  it('closes active SSE stream when an admin changes their own password', async () => {
    const targetStream = await openSseStream(port, { token: targetAdminToken });

    try {
      const res = await request(app)
        .post('/api/auth/change-password')
        .set('x-auth-token', targetAdminToken)
        .send({
          currentPassword: 'TargetPass!1234',
          newPassword: 'NewTargetPass!5678',
        });
      expect(res.status).toBe(200);

      expect(await waitForEnd(targetStream)).toBe(true);

      logService.emitStreamEvent({
        type: 'embedding-sync-progress',
        progress: {
          serverName: 'MARKER_AFTER_SELF_PW_CHANGE',
          current: 1,
          total: 1,
          status: 'completed',
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(targetStream.chunks.join('')).not.toContain('MARKER_AFTER_SELF_PW_CHANGE');
    } finally {
      targetStream.close();
    }
  });

  it('closes active SSE stream when another admin resets only the password via PUT /api/users/:username', async () => {
    const targetStream = await openSseStream(port, { token: targetAdminToken });

    try {
      const res = await request(app)
        .put('/api/users/target-admin')
        .set('x-auth-token', rootAdminToken)
        .send({ newPassword: 'AdminResetPass!5678' });
      expect(res.status).toBe(200);

      expect(await waitForEnd(targetStream)).toBe(true);

      logService.emitStreamEvent({
        type: 'embedding-sync-progress',
        progress: {
          serverName: 'MARKER_AFTER_ADMIN_PW_RESET',
          current: 1,
          total: 1,
          status: 'completed',
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(targetStream.chunks.join('')).not.toContain('MARKER_AFTER_ADMIN_PW_RESET');
    } finally {
      targetStream.close();
    }
  });

  it('closes active SSE stream when an admin is deleted', async () => {
    const targetStream = await openSseStream(port, { token: targetAdminToken });

    try {
      const res = await request(app)
        .delete('/api/users/target-admin')
        .set('x-auth-token', rootAdminToken);
      expect(res.status).toBe(200);

      expect(await waitForEnd(targetStream)).toBe(true);

      logService.emitStreamEvent({
        type: 'embedding-sync-progress',
        progress: {
          serverName: 'MARKER_AFTER_DELETE',
          current: 1,
          total: 1,
          status: 'completed',
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(targetStream.chunks.join('')).not.toContain('MARKER_AFTER_DELETE');
    } finally {
      targetStream.close();
    }
  });

  it('closes active SSE stream via periodic revalidation when DB state changes out-of-band', async () => {
    setLogStreamRevalidationIntervalMs(50);
    const outOfBandStream = await openSseStream(port, { token: targetAdminToken });

    try {
      // Simulate out-of-band DB demotion (e.g. another replica) without firing in-process events
      users[1].isAdmin = false;

      expect(await waitForEnd(outOfBandStream, 1500)).toBe(true);
    } finally {
      outOfBandStream.close();
    }
  });

  it('closes active SSE stream via periodic revalidation when JWT expires', async () => {
    setLogStreamRevalidationIntervalMs(100);
    const shortLivedToken = jwt.sign(
      {
        user: {
          username: users[1].username,
          sessionVersion: getUserSessionVersion(users[1]),
          isAdmin: true,
        },
      },
      JWT_SECRET,
      { expiresIn: '1s' },
    );
    const expiringStream = await openSseStream(port, { token: shortLivedToken });

    try {
      expect(await waitForEnd(expiringStream, 2500)).toBe(true);
    } finally {
      expiringStream.close();
    }
  });

  it('closes active SSE stream when a system bearer key is rotated, revoked, or skipAuth is disabled', async () => {
    setLogStreamRevalidationIntervalMs(50);
    systemKeys = [
      {
        id: 'sys-key-1',
        name: 'System Admin Key',
        token: 'secret-system-key',
        enabled: true,
        accessType: 'all',
        kind: 'system',
      },
      {
        id: 'sys-key-2',
        name: 'Rotatable System Admin Key',
        token: 'initial-rotatable-key',
        enabled: true,
        accessType: 'all',
        kind: 'system',
      },
    ];
    skipAuth = true;

    const revokedKeyStream = await openSseStream(port, {
      headers: { Authorization: 'Bearer secret-system-key' },
    });
    const rotatedKeyStream = await openSseStream(port, {
      headers: { Authorization: 'Bearer initial-rotatable-key' },
    });
    const skipAuthStream = await openSseStream(port);

    try {
      // Remove sys-key-1 and rotate sys-key-2 in place (keeping id & enabled: true)
      systemKeys = [
        {
          id: 'sys-key-2',
          name: 'Rotatable System Admin Key',
          token: 'rotated-new-key-value',
          enabled: true,
          accessType: 'all',
          kind: 'system',
        },
      ];
      skipAuth = false;

      expect(await waitForEnd(revokedKeyStream, 1500)).toBe(true);
      expect(await waitForEnd(rotatedKeyStream, 1500)).toBe(true);
      expect(await waitForEnd(skipAuthStream, 1500)).toBe(true);
    } finally {
      revokedKeyStream.close();
      rotatedKeyStream.close();
      skipAuthStream.close();
    }
  });
});
