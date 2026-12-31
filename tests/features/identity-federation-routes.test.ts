jest.mock('openid-client', () => ({}));

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { clearSettingsCache } from '../../src/config/index.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import {
  getEeIdentityFederationRuntime,
  initializeEeIdentityFederation,
  shutdownEeIdentityFederation,
} from '../../src/features/identityFederation/index.js';
import { createIdentityFederationRouter } from '../../src/features/identityFederation/routes.js';
import { UserContextService } from '../../src/services/userContextService.js';
import type { McpSettings } from '../../src/types/index.js';

describe('EE Identity Federation Admin Router & Opt-in Lifecycle', () => {
  let dir: string;
  const origSettingPath = process.env.MCPHUB_SETTING_PATH;
  const origUseDb = process.env.USE_DB;
  const origEnabled = process.env.MCPHUB_EE_IDENTITY_FEDERATION_ENABLED;
  const origSecret = process.env.MCPHUB_EE_FED_KC_ROUTE_SECRET;
  const serverId = 'f4cc9c93-b3fd-4fee-c9f5-78b7823f662f';

  const buildApp = (isAdmin = true, fetchFn?: typeof fetch) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const user = { id: 'admin-1', username: isAdmin ? 'admin' : 'viewer', password: '', isAdmin };
      (req as any).user = user;
      UserContextService.getInstance().runWithContext(() => next(), user);
    });
    app.use(
      '/api/ee/identity-federation',
      createIdentityFederationRouter({
        getRuntime: () => getEeIdentityFederationRuntime(),
        recordAudit: jest.fn().mockResolvedValue(undefined),
        ...(fetchFn ? { fetchFn } : {}),
      }),
    );
    return app;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcphub-ee-fed-routes-'));
    process.env.MCPHUB_SETTING_PATH = join(dir, 'settings.json');
    process.env.USE_DB = 'false';
    delete process.env.MCPHUB_EE_IDENTITY_FEDERATION_ENABLED;
    delete process.env.MCPHUB_EE_FED_KC_ROUTE_SECRET;

    const settings: McpSettings = {
      mcpServers: {
        protected: {
          id: serverId,
          type: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          owner: 'admin',
          visibility: 'public',
        },
        stdioSrv: {
          id: 'stdio-id-1',
          type: 'stdio',
          command: 'node',
          args: ['-e', 'process.exit(0)'],
          owner: 'admin',
          visibility: 'public',
        },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
      groups: [],
      systemConfig: {
        auth: {
          forwardAuth: {
            enabled: true,
            usernameClaim: 'preferred_username',
            jwks: {
              uri: 'https://idp.example.com/realms/corp/protocol/openid-connect/certs',
              issuer: 'https://idp.example.com/realms/corp',
              audience: 'mcphub',
              algorithms: ['RS256'],
            },
          },
        },
      },
    };
    writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
    clearSettingsCache();
    JsonFileDaoFactory.getInstance().resetInstances();
    setDaoFactory(JsonFileDaoFactory.getInstance());
  });

  afterEach(async () => {
    await shutdownEeIdentityFederation();
    rmSync(dir, { recursive: true, force: true });
    if (origSettingPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
    else process.env.MCPHUB_SETTING_PATH = origSettingPath;
    if (origUseDb === undefined) delete process.env.USE_DB;
    else process.env.USE_DB = origUseDb;
    if (origEnabled === undefined) delete process.env.MCPHUB_EE_IDENTITY_FEDERATION_ENABLED;
    else process.env.MCPHUB_EE_IDENTITY_FEDERATION_ENABLED = origEnabled;
    if (origSecret === undefined) delete process.env.MCPHUB_EE_FED_KC_ROUTE_SECRET;
    else process.env.MCPHUB_EE_FED_KC_ROUTE_SECRET = origSecret;
    clearSettingsCache();
    JsonFileDaoFactory.getInstance().resetInstances();
  });

  test('stays inactive by default and returns 503 on management routes while status reports disabled', async () => {
    expect(await initializeEeIdentityFederation()).toBeNull();
    const app = buildApp(true);

    const status = await request(app).get('/api/ee/identity-federation/status');
    expect(status.status).toBe(200);
    expect(status.body.data.enabled).toBe(false);

    const providers = await request(app).get('/api/ee/identity-federation/providers');
    expect(providers.status).toBe(503);
    expect(providers.body.code).toBe('unavailable');
  });

  test('enforces admin permissions, CRUD validation, URL drift detection, and non-leaking diagnostics', async () => {
    process.env.MCPHUB_EE_IDENTITY_FEDERATION_ENABLED = 'true';
    process.env.MCPHUB_EE_FED_KC_ROUTE_SECRET = 'super-secret-do-not-leak';
    const runtime = await initializeEeIdentityFederation();
    expect(runtime).not.toBeNull();

    // Non-admin denied
    const viewerApp = buildApp(false);
    const denied = await request(viewerApp).get('/api/ee/identity-federation/status');
    expect(denied.status).toBe(403);

    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        issuer: 'https://idp.example.com/realms/corp',
        jwks_uri: 'https://idp.example.com/realms/corp/protocol/openid-connect/certs',
        token_endpoint: 'https://idp.example.com/realms/corp/protocol/openid-connect/token',
      }),
    }) as unknown as typeof fetch;
    const app = buildApp(true, mockFetch);

    // Reject raw client secret
    const rawSecretRes = await request(app)
      .post('/api/ee/identity-federation/providers')
      .send({
        name: 'bad-kc',
        protocol: 'keycloak_rfc8693',
        enabled: true,
        issuer: 'https://idp.example.com/realms/corp',
        jwksUri: 'https://idp.example.com/realms/corp/protocol/openid-connect/certs',
        tokenEndpoint: 'https://idp.example.com/realms/corp/protocol/openid-connect/token',
        clientId: 'mcphub',
        clientAuthMethod: 'client_secret_post',
        clientSecretRef: 'raw-secret-string',
        hubAudience: 'mcphub',
        allowedCallers: ['agent'],
        inboundScopes: ['mcp:invoke', 'tools:read'],
        allowedAlgorithms: ['RS256'],
      });
    expect(rawSecretRes.status).toBe(400);

    // Create valid Keycloak provider
    const createRes = await request(app)
      .post('/api/ee/identity-federation/providers')
      .send({
        name: 'corp-kc',
        protocol: 'keycloak_rfc8693',
        enabled: true,
        issuer: 'https://idp.example.com/realms/corp',
        jwksUri: 'https://idp.example.com/realms/corp/protocol/openid-connect/certs',
        tokenEndpoint: 'https://idp.example.com/realms/corp/protocol/openid-connect/token',
        clientId: 'mcphub',
        clientAuthMethod: 'client_secret_post',
        clientSecretRef: 'env:MCPHUB_EE_FED_KC_ROUTE_SECRET',
        hubAudience: 'mcphub',
        allowedCallers: ['agent'],
        inboundScopes: ['mcp:invoke', 'tools:read'],
        allowedAlgorithms: ['RS256'],
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.secretStatus.resolved).toBe(true);
    expect(JSON.stringify(createRes.body)).not.toContain('super-secret-do-not-leak');
    const providerId = createRes.body.data.id as string;

    // Reject stdio server enrollment
    const stdioRes = await request(app)
      .put('/api/ee/identity-federation/targets/stdio-id-1')
      .send({
        providerId,
        enabled: true,
        expectedUrl: 'https://mcp.example.com/mcp',
        targetAudience: 'protected-tools',
        targetScopes: ['tools:read'],
        requireExactDownstreamScopes: true,
      });
    expect(stdioRes.status).toBe(400);

    // Enroll valid Streamable HTTP target
    const targetRes = await request(app)
      .put(`/api/ee/identity-federation/targets/${serverId}`)
      .send({
        providerId,
        enabled: true,
        expectedUrl: 'https://mcp.example.com/mcp',
        targetAudience: 'protected-tools',
        targetScopes: ['tools:read'],
        requireExactDownstreamScopes: true,
      });
    expect(targetRes.status).toBe(200);
    expect(targetRes.body.data.urlDrift).toBe(false);

    // Run diagnostics
    const diagRes = await request(app).post(
      `/api/ee/identity-federation/providers/${providerId}/diagnose`,
    );
    expect(diagRes.status).toBe(200);
    expect(diagRes.body.data.ok).toBe(true);
    expect(JSON.stringify(diagRes.body)).not.toContain('super-secret-do-not-leak');
  });
});
