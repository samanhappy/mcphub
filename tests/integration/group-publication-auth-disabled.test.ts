jest.mock('openid-client', () => ({}));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { closeModernMcpHandler, handleMcpPostRequest } from '../../src/services/sseService.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';

const groupId = '44444444-4444-4444-8444-444444444444';
const groupRoute = '/mcp/partial';
const partialKeyToken = 'sys-partial-key';

const app = express();
let server: ReturnType<typeof app.listen>;
app.use(express.json());
app.post(
  '/mcp/:group(.*)?',
  mcpConnectionRateLimiter,
  sseUserContextMiddleware,
  handleMcpPostRequest,
);

const rpcModern = (method: string, params: Record<string, unknown> = {}, token?: string) =>
  request(server)
    .post(groupRoute)
    .set('Authorization', token ? `Bearer ${token}` : '')
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', '2026-07-28')
    .set('Mcp-Method', method)
    .set(method === 'resources/read' ? { 'Mcp-Name': String(params.uri) } : {})
    .send({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'publication-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });

const listPromptNames = async (token?: string) =>
  (await rpcModern('prompts/list', {}, token).expect(200)).body.result.prompts.map(
    (prompt: { name: string }) => prompt.name,
  );

let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-group-publication-auth-disabled-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({
      mcpServers: {
        'srv-a': { type: 'stdio', command: 'node', args: ['-e', ''] },
        'srv-b': { type: 'stdio', command: 'node', args: ['-e', ''] },
      },
      users: [{ username: 'admin', password: 'unused', isAdmin: true }],
      groups: [
        {
          id: groupId,
          name: 'partial',
          owner: 'admin',
          visibility: 'public',
          skillsDelivery: 'both',
          servers: ['srv-a', 'srv-b'],
        },
      ],
      prompts: [
        {
          id: 'prompt-group',
          name: 'group_prompt',
          template: 'Group prompt body',
          groupIds: [groupId],
          enabled: true,
        },
        {
          id: 'prompt-global',
          name: 'global_prompt',
          template: 'Global prompt body',
          enabled: true,
        },
      ],
      bearerKeys: [
        {
          id: 'sys-partial',
          name: 'sys-partial',
          token: partialKeyToken,
          kind: 'system',
          enabled: true,
          accessType: 'servers',
          allowedServers: ['srv-a'],
        },
      ],
      systemConfig: {
        routing: { enableBearerAuth: false, enableGlobalRoute: true },
        oauthServer: { enabled: false },
      },
    }),
  );
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  jest.spyOn(process, 'cwd').mockReturnValue(directory);

  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
});

afterAll(async () => {
  jest.restoreAllMocks();
  await closeModernMcpHandler();
  if (server) {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  fs.rmSync(directory, { recursive: true, force: true });
  if (previousPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = previousPath;
});

it('denies group publications to a key that failed its scope check while bearer auth is disabled', async () => {
  // Partial server containment fails the scope check, so the request continues without a
  // recorded key. The presented token still identifies the key and holds no group grant.
  const names = await listPromptNames(partialKeyToken);
  expect(names).not.toContain('group_prompt');
  expect(names).toContain('global_prompt');
});

it('keeps serving the public group to callers that present no key', async () => {
  const names = await listPromptNames();
  expect(names).toContain('group_prompt');
  expect(names).toContain('global_prompt');
});
