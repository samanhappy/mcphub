jest.mock('openid-client', () => ({}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import type { Server as HttpServer } from 'node:http';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { getServerDao } from '../../src/dao/index.js';
import { clearSettingsCache } from '../../src/config/index.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { cleanupAllServers, initializeClientsFromSettings } from '../../src/services/mcpService.js';
import { saveCredentialBinding } from '../../src/services/credentialBindingService.js';
import { handleMcpPostRequest } from '../../src/services/sseService.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import type { McpSettings } from '../../src/types/index.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
  searchToolsByVector: jest.fn(async () => []),
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false })),
}));

const teamId = '11111111-1111-4111-8111-111111111111';
const fixture = path.resolve('tests/fixtures/credential-server.mjs');
let directory: string;
let app: express.Express;
let server: HttpServer;
const previousPath = process.env.MCPHUB_SETTING_PATH;
const previousKey = process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;

const call = (method: string, params: Record<string, unknown> = {}, token = 'alice-key') =>
  request(app)
    .post('/mcp/team')
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', '2026-07-28')
    .set('Mcp-Method', method)
    .set('Mcp-Name', String(params.name ?? ''))
    .send({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-group-grant-cred-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  const settings: McpSettings = {
    users: [
      { username: 'admin', password: 'unused', isAdmin: true },
      { username: 'carol', password: 'unused' },
      { username: 'alice', password: 'unused', userGroups: ['readers'] },
    ],
    mcpServers: {
      personal: {
        type: 'stdio',
        command: process.execPath,
        args: [fixture],
        owner: 'admin',
        visibility: 'group',
        sharedWithUsers: ['carol'],
        allowGroupGrants: true,
        credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY' }],
      },
    },
    groups: [
      {
        id: teamId,
        name: 'team',
        owner: 'carol',
        visibility: 'group',
        sharedWithUserGroups: ['readers'],
        servers: [{ name: 'personal', tools: ['identity'], prompts: [], resources: [] }],
      },
    ],
    bearerKeys: [
      { id: 'alice-key', name: 'alice', token: 'alice-key', kind: 'user', owner: 'alice', enabled: true, accessType: 'all' },
    ],
    systemConfig: {
      routing: { enableGlobalRoute: true, enableGroupNameRoute: true, enableBearerAuth: true, skipAuth: false },
      oauthServer: { enabled: false },
    },
  };
  fs.writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  await initializeClientsFromSettings(true);
  const definition = (await getServerDao().findById('personal'))!;
  await saveCredentialBinding('personal', 'alice', definition, {
    'env.PERSONAL_KEY': 'full-personal',
  });
  app = express();
  app.use(express.json());
  app.post('/mcp/:group(*)', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
  server = await new Promise<HttpServer>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
});

afterAll(async () => {
  cleanupAllServers();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  if (previousPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = previousPath;
  if (previousKey === undefined) delete process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY;
  else process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = previousKey;
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
});

it('resolves a per-user credential runtime for a group-granted server', async () => {
  const listed = await call('tools/list').expect(200);
  expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
    'personal-identity',
  ]);

  const called = await call('tools/call', { name: 'personal-identity', arguments: {} }).expect(200);
  expect(called.body.error).toBeUndefined();
  expect(called.body.result?.isError).not.toBe(true);
  expect(called.body.result.content[0].text).toContain('full-personal');

  const serverBefore = (await getServerDao().findById('personal'))!;
  await getServerDao().update('personal', { sharedWithUsers: [] });
  try {
    const revoked = await call('tools/call', {
      name: 'personal-identity',
      arguments: {},
    }).expect(200);
    expect(revoked.body.error || revoked.body.result?.isError).toBeTruthy();
  } finally {
    await getServerDao().update('personal', { sharedWithUsers: serverBefore.sharedWithUsers });
  }
});
