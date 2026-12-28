import express from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';

jest.mock('../../src/services/mcpService.js', () => ({
  getServerByName: jest.fn(),
  getServerByOAuthState: jest.fn(),
  getServerByPendingOAuthState: jest.fn(),
  connectClientWithDiagnostics: jest.fn(),
  createTransportFromConfig: jest.fn(),
  updateServerToolsCache: jest.fn(),
}));

jest.mock('../../src/services/oauthSettingsStore.js', () => ({
  loadServerConfig: jest.fn(),
}));

jest.mock('../../src/config/index.js', () => ({
  replaceEnvVars: jest.fn((value: unknown) => value),
}));

import {
  handleOAuthCallback,
  resetOAuthStateTrackingForTests,
} from '../../src/controllers/oauthCallbackController.js';
import {
  connectClientWithDiagnostics,
  createTransportFromConfig,
  getServerByOAuthState,
  getServerByPendingOAuthState,
} from '../../src/services/mcpService.js';
import { loadServerConfig } from '../../src/services/oauthSettingsStore.js';

describe('OAuth callback reconnect integration', () => {
  it.each([
    { issRequired: false, iss: undefined, status: 200 },
    { issRequired: true, iss: undefined, status: 400 },
    { issRequired: true, iss: 'https://as.example.com/tenant', status: 200 },
    { issRequired: false, iss: 'https://as.example.com', status: 400 },
  ])(
    'validates persisted issuer context before reconnecting: %j',
    async ({ issRequired, iss, status }) => {
      resetOAuthStateTrackingForTests();
      const serverInfo = {
        name: 'oauth-server',
        status: 'oauth_required' as const,
        config: {
          url: 'https://upstream.example.com/mcp',
          oauth: {
            dynamicRegistration: { enabled: true },
            pendingAuthorization: { issuer: 'https://as.example.com/tenant', issRequired },
          },
        },
        options: undefined,
        transport: {
          finishAuth: jest.fn().mockResolvedValue(undefined),
          close: jest.fn().mockResolvedValue(undefined),
        },
        client: {
          getServerCapabilities: jest.fn().mockReturnValue({ tools: {} }),
          listTools: jest.fn().mockResolvedValue({ tools: [] }),
        },
        tools: [],
        prompts: [],
        resources: [],
        oauth: {
          authorizationUrl: 'https://as.example.com/authorize',
          state: 'state-123',
        },
      };
      const finishAuth = serverInfo.transport.finishAuth;
      const refreshedTransport = { close: jest.fn().mockResolvedValue(undefined) };
      const app = express();
      const limiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 100,
      });
      app.use(limiter);
      app.get('/oauth/callback', (req, res) => {
        void handleOAuthCallback(req, res);
      });

      (getServerByOAuthState as jest.Mock).mockReturnValue(serverInfo);
      (getServerByPendingOAuthState as jest.Mock).mockReturnValue(undefined);
      (loadServerConfig as jest.Mock).mockResolvedValue(serverInfo.config);
      (createTransportFromConfig as jest.Mock).mockResolvedValue(refreshedTransport);
      (connectClientWithDiagnostics as jest.Mock).mockResolvedValue(undefined);

      const response = await request(app)
        .get('/oauth/callback')
        .query({
          code: 'auth-code',
          state: 'state-123',
          ...(iss ? { iss } : {}),
        });

      expect(response.status).toBe(status);
      if (status === 400) {
        expect(finishAuth).not.toHaveBeenCalled();
        return;
      }
      expect(finishAuth).toHaveBeenCalledWith('auth-code', iss);
      expect(connectClientWithDiagnostics).toHaveBeenCalledWith(
        serverInfo.client,
        refreshedTransport,
        expect.objectContaining({ timeout: 60000 }),
      );
      expect(serverInfo.status).toBe('connected');
    },
  );

  it('rejects an unauthenticated forged-state callback without redeeming the code', async () => {
    const serverInfo = {
      name: 'oauth-server',
      status: 'oauth_required' as const,
      config: {
        url: 'https://upstream.example.com/mcp',
        oauth: { dynamicRegistration: { enabled: true } },
      },
      options: undefined,
      transport: {
        finishAuth: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
      },
      client: {
        getServerCapabilities: jest.fn().mockReturnValue({ tools: {} }),
        listTools: jest.fn().mockResolvedValue({ tools: [] }),
      },
      tools: [],
      prompts: [],
      resources: [],
      oauth: {
        authorizationUrl: 'https://as.example.com/authorize',
        state: 'state-123',
      },
    };
    const finishAuth = serverInfo.transport.finishAuth as jest.Mock;
    const app = express();
    const limiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 100,
    });
    app.use(limiter);
    app.get('/oauth/callback', (req, res) => {
      void handleOAuthCallback(req, res);
    });

    // The legacy attack payload: base64url({"server":"oauth-server"}).
    const forgedState = Buffer.from(JSON.stringify({ server: 'oauth-server' }))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    (getServerByOAuthState as jest.Mock).mockReturnValueOnce(undefined);
    (getServerByPendingOAuthState as jest.Mock).mockReturnValue(undefined);

    const response = await request(app)
      .get('/oauth/callback')
      .query({ code: 'attacker-code', state: forgedState });

    expect(response.status).toBe(400);
    expect(finishAuth).not.toHaveBeenCalled();
  });

  it('clears stale recovery state and cancels the pending retry timer after a successful reconnect', async () => {
    resetOAuthStateTrackingForTests();
    let retryTimerFired = false;
    const pendingRetryTimer = setTimeout(() => {
      retryTimerFired = true;
    }, 200);
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');
    const serverInfo = {
      name: 'oauth-server',
      status: 'oauth_required' as const,
      // Recovery state left behind by a failed reconnect while the old
      // transport was down, plus the retry timer scheduled for it.
      recovery: { attempts: 2, lastAttemptAt: Date.now() - 60000, nextAttemptAt: Date.now() + 10000 },
      keepAliveIntervalId: pendingRetryTimer,
      config: {
        url: 'https://upstream.example.com/mcp',
        oauth: {
          dynamicRegistration: { enabled: true },
          pendingAuthorization: { issuer: 'https://as.example.com/tenant', issRequired: false },
        },
      },
      options: undefined,
      transport: {
        finishAuth: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
      },
      client: {
        getServerCapabilities: jest.fn().mockReturnValue({ tools: {} }),
        listTools: jest.fn().mockResolvedValue({ tools: [] }),
      },
      tools: [],
      prompts: [],
      resources: [],
      oauth: {
        authorizationUrl: 'https://as.example.com/authorize',
        state: 'state-123',
      },
    };
    const refreshedTransport = { close: jest.fn().mockResolvedValue(undefined) };
    const app = express();
    const limiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 100,
    });
    app.use(limiter);
    app.get('/oauth/callback', (req, res) => {
      void handleOAuthCallback(req, res);
    });

    (getServerByOAuthState as jest.Mock).mockReturnValue(serverInfo);
    (getServerByPendingOAuthState as jest.Mock).mockReturnValue(undefined);
    (loadServerConfig as jest.Mock).mockResolvedValue(serverInfo.config);
    (createTransportFromConfig as jest.Mock).mockResolvedValue(refreshedTransport);
    (connectClientWithDiagnostics as jest.Mock).mockResolvedValue(undefined);

    const response = await request(app)
      .get('/oauth/callback')
      .query({ code: 'auth-code', state: 'state-123' });

    expect(response.status).toBe(200);
    expect(serverInfo.status).toBe('connected');
    expect(serverInfo.recovery).toBeUndefined();
    expect(clearIntervalSpy).toHaveBeenCalledWith(pendingRetryTimer);
    expect(serverInfo.keepAliveIntervalId).toBeUndefined();

    // Give the stale timer its original chance to fire: it must stay cancelled.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(retryTimerFired).toBe(false);
    clearIntervalSpy.mockRestore();
  });
});
