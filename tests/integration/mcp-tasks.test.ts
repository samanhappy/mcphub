import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import request from 'supertest';
import { z } from 'zod';
import { getServerDao } from '../../src/dao/DaoFactory.js';
import { TestServerHelper } from '../utils/testServerHelper.js';
import {
  cleanupAllServers,
  getServerByName,
  reconnectServer,
} from '../../src/services/mcpService.js';

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));
jest.mock('openid-client', () => ({}));

const extension = 'io.modelcontextprotocol/tasks';
const helper = new TestServerHelper();
let url: string;
const states = new Map<string, string>();
const received: string[] = [];
const upstream = createServer(
  toNodeHandler(
    createMcpHandler(
      () => {
        const server = new Server(
          { name: 'jobs', version: '1' },
          {
            capabilities: { tools: {}, extensions: { [extension]: {} } },
          },
        );
        server.setRequestHandler('tools/list', async () => ({
          tools: [{ name: 'start', inputSchema: { type: 'object' } }],
          ttlMs: 60000,
        }));
        server.setRequestHandler('tools/call', async ({ params }) => {
          if (!server.getClientCapabilities()?.extensions?.[extension])
            return { content: [{ type: 'text', text: 'synchronous' }] };
          const taskId = 'upstream-' + states.size;
          states.set(taskId, 'input_required');
          return {
            resultType: 'task',
            taskId,
            status: 'input_required',
            content: [],
            ttlMs: params.arguments?.expire ? 1 : 60000,
          };
        });
        for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel'] as const) {
          server.setRequestHandler(
            method,
            { params: z.object({ taskId: z.string() }) },
            async ({ taskId }, { mcpReq }) => {
              received.push(method);
              if (!server.getClientCapabilities()?.extensions?.[extension] || !states.has(taskId))
                throw new Error('Missing capability or wrong upstream handle');
              if (method === 'tasks/get') return { taskId, status: states.get(taskId) };
              if (method === 'tasks/cancel') states.set(taskId, 'cancelled');
              else if (mcpReq.inputResponses?.answer?.action === 'decline')
                states.set(taskId, 'failed');
              else if (mcpReq.inputResponses?.answer?.action === 'accept')
                states.set(taskId, 'completed');
              return {};
            },
          );
        }
        return server;
      },
      { legacy: 'reject' },
    ),
  ),
);

beforeAll(async () => {
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as AddressInfo).port;
  const { baseURL } = await helper.createTestServer({
    mcpServers: {
      jobs: {
        type: 'streamable-http',
        url: `http://127.0.0.1:${port}/mcp`,
        owner: 'admin',
        visibility: 'public',
      },
    },
    users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    bearerKeys: ['first', 'second'].map((id) => ({
      id,
      name: id,
      token: id + '-token',
      kind: 'system' as const,
      enabled: true,
      accessType: 'all' as const,
    })),
    systemConfig: { routing: { enableBearerAuth: true } },
  });
  url = baseURL;
  for (let i = 0; i < 200 && !getServerByName('jobs')?.tools.length; i++) await delay(10);
}, 20000);

afterAll(async () => {
  cleanupAllServers();
  await helper.closeTestServer();
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
  token = 'first',
  enabled = true,
  path = '/mcp/jobs',
) {
  const name = params.name ?? params.taskId;
  const res = await request(url)
    .post(path)
    .set('Authorization', 'Bearer ' + token + '-token')
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', '2026-07-28')
    .set('Mcp-Method', method)
    .set(name ? { 'Mcp-Name': String(name) } : {})
    .send({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': enabled
            ? { extensions: { [extension]: {} } }
            : {},
        },
      },
    });
  return res.body;
}

it('isolates concurrent opt-in calls and proxies update, cancellation and repeated polling', async () => {
  expect((await rpc('server/discover')).result.capabilities.extensions[extension]).toEqual({});
  const params = { name: 'start', arguments: {} };
  const [a, b, sync] = await Promise.all([
    rpc('tools/call', params),
    rpc('tools/call', params),
    rpc('tools/call', params, 'first', false),
  ]);
  expect(sync.result.content[0].text).toBe('synchronous');
  expect(a.result.resultType).toBe('task');
  expect(a.result.taskId).not.toMatch(/^upstream-/);
  expect(a.result.taskId).not.toBe(b.result.taskId);
  const first = { taskId: a.result.taskId };
  const second = { taskId: b.result.taskId };
  expect((await rpc('tasks/get', first)).result).toMatchObject({
    ...first,
    status: 'input_required',
  });
  const count = received.length;
  expect((await rpc('tasks/cancel', first, 'second')).error.code).toBe(-32602);
  expect((await rpc('tasks/get', first, 'first', true, '/mcp')).error.code).toBe(-32602);
  expect((await rpc('tasks/get', first, 'first', false)).error.code).toBe(-32021);
  expect((await rpc('tasks/update', first)).error.code).toBe(-32602);
  expect(received).toHaveLength(count);
  expect(
    (await rpc('tasks/update', { ...first, inputResponses: { answer: { action: 'accept' } } }))
      .result.resultType,
  ).toBe('complete');
  expect((await rpc('tasks/cancel', second)).result.resultType).toBe('complete');
  expect((await rpc('tasks/get', first)).result.status).toBe('completed');
  expect((await rpc('tasks/get', second)).result.status).toBe('cancelled');
});

it('expires a handle without forwarding the poll', async () => {
  const { result } = await rpc('tools/call', { name: 'start', arguments: { expire: true } });
  expect(result.resultType).toBe('task');
  await delay(10);
  const count = received.length;
  expect((await rpc('tasks/get', { taskId: result.taskId })).error.code).toBe(-32602);
  expect(received).toHaveLength(count);
});

it('rechecks a disabled tool before forwarding an existing handle', async () => {
  const { result } = await rpc('tools/call', { name: 'start', arguments: {} });
  expect(result.resultType).toBe('task');
  const count = received.length;
  try {
    await getServerDao().update('jobs', { tools: { start: { enabled: false } } });
    expect((await rpc('tasks/cancel', { taskId: result.taskId })).error.code).toBe(-32602);
    expect(received).toHaveLength(count);
  } finally {
    await getServerDao().update('jobs', { tools: {} });
  }
});

it('returns a failed status and invalidates handles when the upstream reconnects', async () => {
  const { result } = await rpc('tools/call', { name: 'start', arguments: {} });
  expect(result.resultType).toBe('task');
  const handle = { taskId: result.taskId };
  await rpc('tasks/update', { ...handle, inputResponses: { answer: { action: 'decline' } } });
  expect((await rpc('tasks/get', handle)).result.status).toBe('failed');
  const count = received.length;
  await reconnectServer('jobs');
  for (let i = 0; i < 200 && getServerByName('jobs')?.status !== 'connected'; i++) await delay(10);
  expect((await rpc('server/discover')).result.capabilities.extensions[extension]).toEqual({});
  expect((await rpc('tasks/get', handle)).error.code).toBe(-32602);
  expect(received).toHaveLength(count);
});
