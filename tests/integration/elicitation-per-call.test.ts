jest.mock('openid-client', () => ({}));
jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));
jest.mock('../../src/services/activityLoggingService.js', () => ({
  getActivityLoggingService: () => ({ logToolCall: jest.fn() }),
}));
jest.mock('../../src/services/toolResultCompressionService.js', () => ({
  maybeCompressToolResult: (result: unknown) => result,
}));
jest.mock('../../src/services/betterAuthConfig.js', () => ({
  getBetterAuthRuntimeConfig: jest.fn(async () => ({ enabled: false })),
}));

jest.mock('../../src/utils/smartRouting.js', () => {
  const actual = jest.requireActual('../../src/utils/smartRouting.js');
  return { ...actual, getSmartRoutingConfig: jest.fn(actual.getSmartRoutingConfig) };
});

import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernTransport,
} from '@modelcontextprotocol/client';
import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node';
import { Client } from '@modelcontextprotocol/sdk-v1/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk-v1/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk-v1/types.js';
import type { ClientCapabilities } from '@modelcontextprotocol/sdk-v1/types.js';
import { createMcpHandler, inputRequired, Server } from '@modelcontextprotocol/server';
import express from 'express';
import { clearSettingsCache, getNameSeparator } from '../../src/config/index.js';
import { getServerDao, JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import {
  cleanupAllServers,
  getServerByName,
  getServersInfo,
  handleCallToolRequest,
  initializeClientsFromSettings,
} from '../../src/services/mcpService.js';
import { DEFAULT_CODE_MODE_CONFIG } from '../../src/services/codeMode/types.js';
import { PersonalOAuthContext } from '../../src/services/personalOAuthService.js';
import { RequestContextService } from '../../src/services/requestContextService.js';
import { registerRequestScopedRuntimeStrategy } from '../../src/services/requestScopedRuntime.js';
import {
  closeModernMcpHandler,
  handleMcpOtherRequest,
  handleMcpPostRequest,
  transports,
} from '../../src/services/sseService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import type { McpSettings } from '../../src/types/index.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';
import { getSmartRoutingConfig } from '../../src/utils/smartRouting.js';
import { smartRoutingPathMiddleware } from '../../src/utils/smartRoutingPath.js';

const CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const REQUEST_SCOPED_ID = 'a3a7f7e0-2f1c-4b8e-9c55-0f8a5c9f7d11';

type Seen = { method: string; capabilities: any; authorization?: string; tenant?: string };
const modernSeen: Seen[] = [];
const legacyInitializes: { server: string; params: any }[] = [];
const clients: { close(): Promise<void> }[] = [];
const listeners: HttpServer[] = [];
let unregister: (() => void) | undefined;
let baseUrl: string;
let directory: string;
const originalEnv = {
  MCPHUB_SETTING_PATH: process.env.MCPHUB_SETTING_PATH,
  MCPHUB_CREDENTIAL_ENCRYPTION_KEY: process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY,
  USE_DB: process.env.USE_DB,
};

const readBody = async (req: IncomingMessage): Promise<any> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
};

const listen = (listener: HttpServer): Promise<string> =>
  new Promise((resolve) => {
    listeners.push(listener);
    listener.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(listener.address() as { port: number }).port}`),
    );
  });

const approval = (mode: 'form' | 'url', message: string) =>
  mode === 'url'
    ? {
        method: 'elicitation/create' as const,
        params: { mode, message, url: 'https://example.com' },
      }
    : {
        method: 'elicitation/create' as const,
        params: {
          mode,
          message,
          requestedSchema: {
            type: 'object' as const,
            properties: { choice: { type: 'string' as const } },
          },
        },
      };

/** A 2026-07-28 upstream whose `ask` tool needs one approval per round. */
const startModernUpstream = () => {
  const handler = toNodeHandler(
    createMcpHandler(
      () => {
        const fixture = new Server(
          { name: 'modern', version: '1' },
          { capabilities: { tools: {}, prompts: {}, resources: {} } },
        );
        fixture.setRequestHandler('tools/list', async () => ({
          tools: [{ name: 'ask', inputSchema: { type: 'object' } }],
          ttlMs: 60_000,
        }));
        fixture.setRequestHandler('prompts/list', async () => ({ prompts: [{ name: 'hello' }] }));
        fixture.setRequestHandler('prompts/get', async () => ({
          messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }],
        }));
        fixture.setRequestHandler('resources/list', async () => ({
          resources: [{ uri: 'test://doc', name: 'doc' }],
        }));
        fixture.setRequestHandler('resources/read', async () => ({
          contents: [{ uri: 'test://doc', text: 'doc' }],
        }));
        fixture.setRequestHandler('tools/call', async ({ params }, { mcpReq }) => {
          const args = (params.arguments ?? {}) as Record<string, any>;
          const rounds = Number(args.rounds ?? 1);
          const done = Number(mcpReq.requestState() ?? 0);
          if (done >= rounds) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ asked: args.message, ...mcpReq.inputResponses?.approval }),
                },
              ],
            };
          }
          return inputRequired({
            requestState: String(done + 1),
            inputRequests: { approval: approval(args.mode ?? 'form', String(args.message)) },
          });
        });
        return fixture;
      },
      { legacy: 'reject' },
    ),
  );
  return listen(
    createServer(async (req, res) => {
      const body = await readBody(req);
      if (body?.method) {
        modernSeen.push({
          method: body.method,
          capabilities: body.params?._meta?.[CAPABILITIES],
          authorization: req.headers.authorization,
          tenant: req.headers['x-tenant'] as string | undefined,
        });
      }
      const args = body?.method === 'tools/call' ? body.params.arguments : undefined;
      if (args?.ignoreCapabilities) {
        // Written by hand: the SDK server refuses to ask for what the client did not declare.
        const answer = body.params?.inputResponses?.approval;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: answer
              ? {
                  resultType: 'complete',
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({ asked: args.message, ...answer }),
                    },
                  ],
                }
              : {
                  resultType: 'input_required',
                  requestState: '1',
                  inputRequests: { approval: approval(args.mode, args.message) },
                },
          }),
        );
        return;
      }
      await handler(req, res, body);
    }),
  );
};

/**
 * A 2025-11-25 upstream that asks without checking what the client declared. `probeStatus` is its
 * answer to the discovery probe: a 5xx makes the hub retry the handshake on a fresh transport.
 */
const startLegacyUpstream = (server: string, probeStatus: number) => {
  const sessions = new Map<string, NodeStreamableHTTPServerTransport>();
  return listen(
    createServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      let transport = sessions.get(String(req.headers['mcp-session-id']));
      if (body?.method === 'initialize') {
        legacyInitializes.push({ server, params: body.params });
        transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (id) => void sessions.set(id, transport!),
        });
        const fixture = new Server(
          { name: 'legacy', version: '1' },
          { capabilities: { tools: {} }, enforceStrictCapabilities: false },
        );
        fixture.setRequestHandler('tools/list', async () => ({
          tools: [{ name: 'ask', inputSchema: { type: 'object' } }],
        }));
        fixture.setRequestHandler('tools/call', async (_request, { mcpReq }) => {
          // Bypass the server's own capability check to prove the hub refuses it.
          (fixture as any)._clientCapabilities = { elicitation: { form: {} } };
          try {
            const answer = await mcpReq.send(approval('form', 'legacy question') as any);
            return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
          } catch (error) {
            return {
              content: [
                { type: 'text', text: JSON.stringify({ code: (error as { code?: number }).code }) },
              ],
            };
          }
        });
        await fixture.connect(transport);
      }
      if (!transport) {
        res.writeHead(probeStatus).end();
        return;
      }
      await transport.handleRequest(req, res, body);
    }),
  );
};

const connectUpstreams = async () => {
  await initializeClientsFromSettings(true);
  const deadline = Date.now() + 10_000;
  while (
    ['shared', 'tenant', 'legacy', 'flaky'].some(
      (name) => getServerByName(name)?.tools.length !== 1,
    ) &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

beforeAll(async () => {
  const modernUrl = await startModernUpstream();
  const legacyUrl = await startLegacyUpstream('legacy', 400);
  const flakyUrl = await startLegacyUpstream('flaky', 503);
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-elicitation-call-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  process.env.MCPHUB_CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  process.env.USE_DB = 'false';
  const upstream = {
    type: 'streamable-http' as const,
    url: modernUrl,
    owner: 'admin',
    visibility: 'public' as const,
  };
  const key = (username: string, kind: 'system' | 'user') => ({
    id: username,
    name: username,
    token: `${username}-token`,
    kind,
    ...(kind === 'user' ? { owner: username } : {}),
    enabled: true,
    accessType: 'all' as const,
    createdAt: new Date().toISOString(),
  });
  const settings: McpSettings = {
    mcpServers: {
      shared: upstream,
      tenant: { ...upstream, passthroughHeaders: ['X-Tenant'] },
      personal: { ...upstream, oauth: { identityMode: 'personal', clientId: 'client' } },
      scoped: { ...upstream, id: REQUEST_SCOPED_ID },
      legacy: { ...upstream, url: legacyUrl },
      flaky: { ...upstream, url: flakyUrl },
      routed: {
        type: 'route',
        owner: 'admin',
        visibility: 'public',
        route: { primary: 'shared', members: { main: 'shared', mine: 'personal' } },
      },
      routedPersonal: {
        type: 'route',
        owner: 'admin',
        visibility: 'public',
        route: { primary: 'personal', members: { mine: 'personal' }, defaultRoute: 'mine' },
      },
    },
    users: ['admin', 'alice', 'bob'].map((username) => ({
      username,
      password: 'unused',
      isAdmin: username === 'admin',
    })),
    groups: [{ id: 'routes-id', name: 'routes', servers: ['routed'], visibility: 'public' }],
    bearerKeys: [key('system', 'system'), key('alice', 'user'), key('bob', 'user')],
    systemConfig: {
      routing: { enableGlobalRoute: true, enableGroupNameRoute: true, enableBearerAuth: true },
      oauthServer: { enabled: false },
    },
  };
  fs.writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  unregister = registerRequestScopedRuntimeStrategy({
    id: 'elicitation-test',
    isTarget: (config) => config.id === REQUEST_SCOPED_ID,
    grantFromToken: () => undefined,
    authorize: async (_name, _definition, principal, _grant, signal) => ({
      value: `minted-${principal.username}`,
      expiresAt: Date.now() + 60_000,
      signal,
    }),
  });
  const personal = (await getServerDao().findById('personal'))!;
  for (const username of ['alice', 'bob']) {
    const context = await PersonalOAuthContext.load('personal', username, personal);
    await context.persistTokens('personal', { accessToken: `oauth-${username}` });
  }
  await connectUpstreams();
  expect(getServerByName('shared')?.client?.getProtocolEra()).toBe('modern');
  expect(getServerByName('tenant')?.client?.getProtocolEra()).toBe('modern');
  expect(getServerByName('legacy')?.client?.getProtocolEra()).toBe('legacy');
  expect(getServerByName('flaky')?.client?.getProtocolEra()).toBe('legacy');

  const app = express();
  app.use('/mcp', express.json());
  const middlewares = [
    mcpConnectionRateLimiter,
    smartRoutingPathMiddleware,
    sseUserContextMiddleware,
  ];
  app.post('/mcp/:group(.*)?', ...middlewares, handleMcpPostRequest);
  app.all('/mcp/:group(.*)?', ...middlewares, handleMcpOtherRequest);
  baseUrl = await listen(createServer(app));
}, 20_000);

beforeEach(() => {
  modernSeen.length = 0;
});

afterAll(async () => {
  for (const client of clients) await client.close();
  for (const entry of Object.values(transports)) await entry.transport.close();
  await closeModernMcpHandler();
  unregister?.();
  cleanupAllServers();
  for (const listener of listeners) {
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
});

type Options = { token?: string; route?: string; headers?: Record<string, string> };
const connect = async (
  elicitation: ClientCapabilities['elicitation'] | undefined,
  { token = 'system-token', route = '', headers = {} }: Options = {},
) => {
  const client = new Client(
    { name: 'per-call', version: '1' },
    { capabilities: elicitation ? { elicitation } : {} },
  );
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp${route}`), {
      requestInit: { headers: { Authorization: `Bearer ${token}`, ...headers } },
    }),
  );
  return client;
};

/** Holds every question until the test answers it, recording what each session was asked. */
const hold = (client: Client) => {
  const asked: string[] = [];
  const answers = new Map<string, (choice: string) => void>();
  const waiters = new Map<string, () => void>();
  client.setRequestHandler(ElicitRequestSchema, (request) => {
    const { message } = request.params;
    asked.push(message);
    return new Promise((resolve) => {
      answers.set(message, (choice) => resolve({ action: 'accept', content: { choice } }));
      waiters.get(message)?.();
    });
  });
  return {
    asked,
    answer: (message: string, choice: string) => answers.get(message)!(choice),
    until: (message: string) =>
      asked.includes(message)
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.set(message, resolve)),
  };
};

const tool = (server: string, name = 'ask') => `${server}${getNameSeparator()}${name}`;
const ask = (
  client: Client,
  server: string,
  message: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
) =>
  client.callTool({ name: tool(server), arguments: { message, ...args } }, undefined, { signal });
const text = (result: any): string => result.content[0].text;
const read = (result: any) => {
  if (result.isError) throw new Error(text(result));
  return JSON.parse(text(result));
};
const callCapabilities = () =>
  modernSeen.filter(({ method }) => method === 'tools/call').map((entry) => entry.capabilities);

const sharingCases = [
  ['shared', 'system-token'],
  ['personal OAuth', 'alice-token'],
] as const;

describe.each(sharingCases)('%s connection', (label, token) => {
  const server = label === 'shared' ? 'shared' : 'personal';

  test('routes concurrent questions to the session that made each call', async () => {
    const first = await connect({ form: {} }, { token });
    const second = await connect({ form: {} }, { token });
    const firstUser = hold(first);
    const secondUser = hold(second);

    const calls = [
      ask(first, server, 'first-a'),
      ask(second, server, 'second'),
      ask(first, server, 'first-b'),
    ];
    // All three wait at the same time: calls on this connection are not serialized.
    await Promise.all([
      firstUser.until('first-a'),
      secondUser.until('second'),
      firstUser.until('first-b'),
    ]);
    firstUser.answer('first-b', 'b');
    secondUser.answer('second', 's');
    firstUser.answer('first-a', 'a');

    const results = (await Promise.all(calls)).map(read);
    expect(results).toEqual([
      { asked: 'first-a', action: 'accept', content: { choice: 'a' } },
      { asked: 'second', action: 'accept', content: { choice: 's' } },
      { asked: 'first-b', action: 'accept', content: { choice: 'b' } },
    ]);
    expect([...firstUser.asked].sort()).toEqual(['first-a', 'first-b']);
    expect(secondUser.asked).toEqual(['second']);
    // One upstream connection served both sessions.
    expect(
      modernSeen.filter(({ method }) => method === 'server/discover').length,
    ).toBeLessThanOrEqual(1);
  });

  test('cancelling one call leaves the other pending call and the connection usable', async () => {
    const cancelled = await connect({ form: {} }, { token });
    const other = await connect({ form: {} }, { token });
    const cancelledUser = hold(cancelled);
    const otherUser = hold(other);
    const abort = new AbortController();
    const dropped = expect(ask(cancelled, server, 'dropped', {}, abort.signal)).rejects.toThrow();
    const kept = ask(other, server, 'kept');
    await Promise.all([cancelledUser.until('dropped'), otherUser.until('kept')]);
    abort.abort();
    await dropped;

    modernSeen.length = 0;
    otherUser.answer('kept', 'yes');
    expect(read(await kept).content).toEqual({ choice: 'yes' });
    const next = ask(other, server, 'next');
    await otherUser.until('next');
    otherUser.answer('next', 'again');
    expect(read(await next).content).toEqual({ choice: 'again' });
    expect(cancelledUser.asked).toEqual(['dropped']);
    expect(modernSeen.some(({ method }) => method === 'server/discover')).toBe(false);
  });

  // These codes read as upstream HTTP failures, which reconnect or mark down a shared connection.
  test.each([401, 404, 500])(
    'a session that answers with error %i does not disturb another pending call',
    async (code) => {
      const failing = await connect({ form: {} }, { token });
      const other = await connect({ form: {} }, { token });
      const otherUser = hold(other);
      let asked = 0;
      failing.setRequestHandler(ElicitRequestSchema, () => {
        asked += 1;
        throw Object.assign(new Error('form failed'), { code });
      });
      const kept = ask(other, server, 'kept');
      kept.catch(() => undefined); // Reported below; a failed assertion must not leave it unhandled.
      await otherUser.until('kept');

      modernSeen.length = 0;
      const failed: any = await ask(failing, server, 'failing');
      expect(failed.isError).toBe(true);
      expect(text(failed)).toContain('form failed');
      expect(asked).toBe(1);
      if (server === 'shared') expect(getServerByName(server)?.status).toBe('connected');

      otherUser.answer('kept', 'yes');
      expect(read(await kept).content).toEqual({ choice: 'yes' });
      expect(modernSeen.some(({ method }) => method === 'server/discover')).toBe(false);
    },
  );
});

test.each(['decline', 'cancel'] as const)('returns a %s answer unchanged', async (action) => {
  const client = await connect({ form: {} });
  client.setRequestHandler(ElicitRequestSchema, async () => ({ action }));
  expect(read(await ask(client, 'shared', 'question'))).toEqual({ asked: 'question', action });
});

test('answers several rounds of one call', async () => {
  const client = await connect({ form: {} });
  const handler = jest.fn(async () => ({ action: 'accept' as const, content: { choice: 'yes' } }));
  client.setRequestHandler(ElicitRequestSchema, handler);
  expect(read(await ask(client, 'shared', 'twice', { rounds: 2 })).content.choice).toBe('yes');
  expect(handler).toHaveBeenCalledTimes(2);
  expect(callCapabilities().map((capabilities) => capabilities.elicitation)).toEqual([
    { form: {} },
    { form: {} },
    { form: {} },
  ]);
});

test('keeps per-user credentials apart while forwarding', async () => {
  const alice = await connect({ form: {} }, { token: 'alice-token' });
  const bob = await connect({ form: {} }, { token: 'bob-token' });
  const aliceUser = hold(alice);
  const bobUser = hold(bob);
  const calls = [ask(alice, 'personal', 'for alice'), ask(bob, 'personal', 'for bob')];
  await Promise.all([aliceUser.until('for alice'), bobUser.until('for bob')]);
  bobUser.answer('for bob', 'bob');
  aliceUser.answer('for alice', 'alice');
  const [aliceResult, bobResult] = (await Promise.all(calls)).map(read);
  expect(aliceResult.content.choice).toBe('alice');
  expect(bobResult.content.choice).toBe('bob');
  expect(
    new Set(
      modernSeen
        .filter(({ method }) => method === 'tools/call')
        .map((entry) => entry.authorization),
    ),
  ).toEqual(new Set(['Bearer oauth-alice', 'Bearer oauth-bob']));
});

test('forwards on the disposable client used for passthrough headers', async () => {
  const client = await connect({ form: {} }, { headers: { 'X-Tenant': 'acme' } });
  client.setRequestHandler(ElicitRequestSchema, async () => ({
    action: 'accept',
    content: { choice: 'yes' },
  }));
  expect(read(await ask(client, 'tenant', 'tenant question')).content.choice).toBe('yes');
  expect(modernSeen.filter(({ method }) => method === 'tools/call')).toEqual([
    expect.objectContaining({ tenant: 'acme' }),
    expect.objectContaining({ tenant: 'acme' }),
  ]);
});

test('forwards through the smart call_tool path', async () => {
  const client = await connect({ form: {} }, { route: '/$smart' });
  client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'decline' }));
  const result = await client.callTool({
    name: 'call_tool',
    arguments: { toolName: tool('shared'), arguments: { message: 'smart' } },
  });
  expect(read(result)).toEqual({ asked: 'smart', action: 'decline' });
});

test('rejects questions raised while Code Mode runs a script', async () => {
  const smartRouting = jest.mocked(getSmartRoutingConfig);
  const original = smartRouting.getMockImplementation()!;
  smartRouting.mockImplementation(async () => ({
    ...(await original()),
    enabled: true,
    codeMode: { ...DEFAULT_CODE_MODE_CONFIG, enabled: true },
  }));
  try {
    const client = await connect({ form: {} }, { route: '/$smart' });
    const handler = jest.fn();
    client.setRequestHandler(ElicitRequestSchema, handler);
    const result = await client.callTool({
      name: 'execute_code',
      arguments: {
        code: `
          try {
            return await tools.call(${JSON.stringify(tool('shared'))}, { message: 'scripted' });
          } catch (error) {
            return { refused: error.message };
          }
        `,
      },
    });
    expect(read(result).value.refused).toContain('do not declare the required capability');
    expect(callCapabilities().map((capabilities) => capabilities.elicitation)).toEqual([undefined]);
    expect(handler).not.toHaveBeenCalled();
  } finally {
    smartRouting.mockImplementation(original);
  }
}, 20_000);

test('advertises nothing for a session without elicitation', async () => {
  const client = await connect(undefined);
  const result = await ask(client, 'shared', 'question');
  expect(result.isError).toBe(true);
  expect(text(result)).toContain('do not declare the required capability');
  expect(callCapabilities()).toHaveLength(1);
  expect(callCapabilities()[0].elicitation).toBeUndefined();
});

test('advertises only URL mode for a session that declares it alone', async () => {
  const client = await connect({ url: {} });
  const handler = jest.fn(async () => ({ action: 'decline' as const }));
  client.setRequestHandler(ElicitRequestSchema, handler);
  expect(read(await ask(client, 'shared', 'url only', { mode: 'url' }))).toEqual({
    asked: 'url only',
    action: 'decline',
  });
  expect(handler).toHaveBeenCalledTimes(1);
  expect(callCapabilities()[0].elicitation).toEqual({ url: {} });
});

test.each([{ form: {} }, { form: {}, url: {} }])(
  'answers a URL question from an upstream that ignores capabilities when the session declares %j',
  async (elicitation) => {
    const client = await connect(elicitation);
    const user = hold(client);
    const call = ask(client, 'shared', 'open', { mode: 'url', ignoreCapabilities: true });
    if (!elicitation.url) {
      // URL mode was never advertised, so the session is not asked and the question is declined.
      expect(read(await call)).toEqual({ asked: 'open', action: 'decline' });
      expect(user.asked).toEqual([]);
      return;
    }
    await user.until('open');
    user.answer('open', 'yes');
    expect(read(await call)).toEqual({
      asked: 'open',
      action: 'accept',
      content: { choice: 'yes' },
    });
    expect(user.asked).toEqual(['open']);
  },
);

test('forwards a form question from that same upstream', async () => {
  const client = await connect({ form: {} });
  const user = hold(client);
  const abort = new AbortController();
  const call = ask(
    client,
    'shared',
    'raw form',
    { mode: 'form', ignoreCapabilities: true },
    abort.signal,
  );
  const ended = expect(call).rejects.toThrow();
  await user.until('raw form'); // It would ask forever, so stop after the first question.
  abort.abort();
  await ended;
});

test('forwards a URL question only when the session declared URL mode', async () => {
  const client = await connect({ form: {}, url: {} });
  const handler = jest.fn(async () => ({ action: 'accept' as const }));
  client.setRequestHandler(ElicitRequestSchema, handler);
  expect(read(await ask(client, 'shared', 'open a link', { mode: 'url' }))).toEqual({
    asked: 'open a link',
    action: 'accept',
  });
  expect(handler.mock.calls[0][0].params).toMatchObject({
    mode: 'url',
    url: 'https://example.com',
  });
  expect(callCapabilities()[0].elicitation).toEqual({ form: {}, url: {} });
});

test('bridges multiple form rounds for modern stateless sessions', async () => {
  const client = new ModernClient(
    { name: 'stateless', version: '1' },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: 'auto' } },
  );
  clients.push(client);
  await client.connect(
    new ModernTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: 'Bearer system-token' } },
    }),
  );
  const handler = jest.fn(async () => ({ action: 'decline' as const }));
  client.setRequestHandler('elicitation/create', handler);
  const result = await client.callTool({
    name: tool('shared'),
    arguments: { message: 'x', rounds: 2 },
  });
  expect(handler).toHaveBeenCalledTimes(2);
  expect(read(result).action).toBe('decline');
  expect(callCapabilities()[0].elicitation).toEqual({ form: {} });
});

describe('a modern stateless question from a route member', () => {
  const connectModern = async (
    route: string,
    routeKey: string | (() => string),
    token = 'system-token',
  ) => {
    const client = new ModernClient(
      { name: 'stateless-route', version: '1' },
      { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: 'auto' } },
    );
    clients.push(client);
    await client.connect(
      new ModernTransport(new URL(`${baseUrl}/mcp/${route}`), {
        fetch: (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set('Authorization', `Bearer ${token}`);
          headers.set('X-MCP-Route', typeof routeKey === 'string' ? routeKey : routeKey());
          return fetch(url, { ...init, headers });
        },
      }),
    );
    return client;
  };
  const accept = async () => ({ action: 'accept' as const, content: { choice: 'yes' } });

  test.each([
    ['its own endpoint', 'routed', 'ask', 'main', 'system-token'],
    ['a group', 'routes', tool('routed'), 'main', 'system-token'],
    ['the global endpoint', '', tool('routed'), 'main', 'system-token'],
    ['a personal member', 'routed', 'ask', 'mine', 'alice-token'],
  ])('is answered through %s', async (_label, route, name, routeKey, token) => {
    const client = await connectModern(route, routeKey, token);
    const handler = jest.fn(accept);
    client.setRequestHandler('elicitation/create', handler);
    const result = await client.callTool({ name, arguments: { message: 'x', rounds: 2 } });
    expect(read(result).content.choice).toBe('yes');
    expect(handler).toHaveBeenCalledTimes(2);
  });

  test('is not answered under another route key', async () => {
    let routeKey = 'main';
    const client = await connectModern('routed', () => routeKey, 'alice-token');
    client.setRequestHandler('elicitation/create', () => {
      routeKey = 'mine';
      return accept();
    });
    await expect(client.callTool({ name: 'ask', arguments: { message: 'x' } })).rejects.toThrow(
      'Invalid or expired elicitation response',
    );
  });

  test('is not answered once the tool is disabled on the route', async () => {
    const client = await connectModern('routed', 'main');
    client.setRequestHandler('elicitation/create', async () => {
      await getServerDao().update('routed', { tools: { [tool('routed')]: { enabled: false } } });
      return accept();
    });
    try {
      await expect(client.callTool({ name: 'ask', arguments: { message: 'x' } })).rejects.toThrow(
        'Invalid or expired elicitation response',
      );
    } finally {
      await getServerDao().update('routed', { tools: {} });
    }
  });
});

test('shows a route over a personal primary as healthy to users who connected it', async () => {
  const statusFor = async (username: string) =>
    (
      await getServersInfo(
        undefined,
        undefined,
        { username, isAdmin: username === 'admin' },
        undefined,
        {
          preferIdleCatalog: true,
        },
      )
    ).find((info) => info.name === 'routedPersonal')?.routeStatus;
  expect(await statusFor('alice')).toMatchObject({ status: 'ok', members: [{ status: 'ok' }] });
  // The admin has not connected an account, and does not see alice's connection.
  expect(await statusFor('admin')).toMatchObject({ status: 'error' });

  const client = await connect({ form: {} }, { token: 'alice-token', route: '/routedPersonal' });
  expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(['ask']);
});

test('advertises elicitation on tool calls only', async () => {
  // Reconnect so discovery and the initial lists are part of what the upstream sees.
  cleanupAllServers();
  modernSeen.length = 0;
  legacyInitializes.length = 0;
  await connectUpstreams();
  const client = await connect({ form: {} }, { token: 'alice-token' });
  client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'cancel' }));
  await client.listTools();
  await client.getPrompt({ name: tool('shared', 'hello') });
  await client.readResource({ uri: 'test://doc' });
  expect(read(await ask(client, 'personal', 'question')).action).toBe('cancel');

  const methods = new Set(modernSeen.map(({ method }) => method));
  for (const method of [
    'server/discover',
    'tools/list',
    'prompts/list',
    'prompts/get',
    'resources/list',
    'resources/read',
    'tools/call',
  ]) {
    expect(methods).toContain(method);
  }
  for (const { method, capabilities } of modernSeen) {
    // The other declared capabilities are left alone.
    expect(capabilities?.extensions ?? capabilities?.experimental).toBeDefined();
    if (method === 'tools/call') expect(capabilities.elicitation).toEqual({ form: {} });
    else expect(capabilities.elicitation).toBeUndefined();
  }
  // Both fell back to the legacy handshake, `flaky` on a fresh transport.
  expect(legacyInitializes.map(({ server }) => server).sort()).toEqual(['flaky', 'legacy']);
  for (const { params } of legacyInitializes) {
    expect(params.protocolVersion).toBe('2025-11-25');
    expect(params.capabilities).not.toHaveProperty('elicitation');
  }
});

test('refuses a question from a legacy upstream on a shared connection', async () => {
  const client = await connect({ form: {} });
  const handler = jest.fn();
  client.setRequestHandler(ElicitRequestSchema, handler);
  // The same JSON-RPC answer as a client without an elicitation handler.
  expect(read(await ask(client, 'legacy', 'question'))).toEqual({ code: -32601 });
  expect(handler).not.toHaveBeenCalled();
});

test('forwards on a request-scoped connection when the request has a live session', async () => {
  // HTTP only grants request-scoped access to stateless requests, which cannot be asked anything,
  // so drive the handler with a granted, sessionful request.
  const client = await connect({ form: {} });
  const sessionId = (client.transport as StreamableHTTPClientTransport).sessionId!;
  const call = (signal: AbortSignal, send: jest.Mock) =>
    UserContextService.getInstance().runWithContext(
      () =>
        RequestContextService.getInstance().runWithCustomRequestContext(
          { headers: {}, requestScopedGrants: new Map([['elicitation-test', true]]) },
          () =>
            handleCallToolRequest(
              { params: { name: tool('scoped'), arguments: { message: 'scoped question' } } },
              { sessionId, mcpReq: { send, signal } },
            ),
        ),
      { username: 'alice', password: '', isAdmin: false },
    );
  const send = jest.fn(async () => ({ action: 'accept', content: { choice: 'yes' } }));
  expect(read(await call(new AbortController().signal, send))).toEqual({
    asked: 'scoped question',
    action: 'accept',
    content: { choice: 'yes' },
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    modernSeen.filter(({ method }) => method === 'tools/call').map((entry) => entry.authorization),
  ).toEqual(['Bearer minted-alice', 'Bearer minted-alice']);
  expect(modernSeen.filter(({ capabilities }) => capabilities.elicitation)).toHaveLength(2);
});
