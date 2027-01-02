import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import { getServerDao } from '../../src/dao/DaoFactory.js';
import {
  cleanupAllServers,
  drainStdioTerminations,
  getServerByName,
  previewGroupSkills,
} from '../../src/services/mcpService.js';
import { closeModernMcpHandler } from '../../src/services/sseService.js';
import type { ServerConfig } from '../../src/types/index.js';
import { TestServerHelper } from '../utils/testServerHelper.js';

jest.mock('../../src/services/mcpOAuthProvider.js', () => ({
  createOAuthProvider: jest.fn(async () => undefined),
}));
jest.mock('openid-client', () => ({}));

const extension = 'io.modelcontextprotocol/skills';
const uri = 'skill://refund/SKILL.md';
const helper = new TestServerHelper();
let baseURL: string;
let env: { restore(): void };

const stdio = (extra: Partial<ServerConfig> = {}): ServerConfig => ({
  type: 'stdio',
  command: process.execPath,
  args: [path.resolve('tests/fixtures/skills-server.mjs')],
  owner: 'admin',
  visibility: 'public',
  enabled: true,
  ...extra,
});

const call = async (route: string, method: string, params: Record<string, unknown> = {}) =>
  (
    await request(baseURL)
      .post(`/mcp/${route}`)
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
            'io.modelcontextprotocol/clientInfo': { name: 'stdio-skills-test', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': { extensions: { [extension]: {} } },
          },
        },
      })
  ).body;
const listed = async (route: string) =>
  (await call(route, 'skills/list')).result?.skills.map((skill: { uri: string }) => skill.uri);

const waitUntil = async (predicate: () => boolean) => {
  const deadline = Date.now() + 8000;
  while (!predicate() && Date.now() < deadline) await delay(20);
  expect(predicate()).toBe(true);
};

beforeAll(async () => {
  env = jest.replaceProperty(process, 'env', { ...process.env, USE_DB: 'false' });
  const group = (id: number, name: string, servers: string[]) => ({
    id: `${id}1111111-1111-4111-8111-111111111111`,
    name,
    owner: 'admin',
    visibility: 'public' as const,
    servers,
  });
  ({ baseURL } = await helper.createTestServer({
    mcpServers: {
      modern: stdio(),
      legacy: stdio({ protocolNegotiation: 'legacy' }),
      'on-demand': stdio({ startOnDemand: true }),
    },
    groups: [
      group(1, 'team', ['modern', 'legacy', 'on-demand']),
      group(2, 'unsupported', ['legacy', 'on-demand']),
    ],
    users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    systemConfig: {
      routing: { enableGlobalRoute: true, enableGroupNameRoute: true, enableBearerAuth: false },
    },
  } as never));
  await waitUntil(() =>
    ['modern', 'legacy'].every((name) => getServerByName(name)?.status === 'connected'),
  );
}, 30000);

afterAll(async () => {
  cleanupAllServers();
  await drainStdioTerminations();
  await closeModernMcpHandler();
  await helper.closeTestServer();
  env.restore();
});

it.each(['modern', 'team'])(
  'lists and reads the Skills of a STDIO server on /mcp/%s',
  async (route) => {
    expect(getServerByName('modern')?.client?.getProtocolEra?.()).toBe('modern');
    expect(await listed(route)).toEqual([uri]);
    expect((await call(route, 'skills/get', { uri })).result.skill.uri).toBe(uri);
    expect((await call(route, 'resources/read', { uri })).result.contents[0].text).toContain(
      'Exchange only',
    );
  },
);

it('shows the Skills of a STDIO server in the dashboard', async () => {
  await waitUntil(() => getServerByName('modern')?.upstreamSkills?.length === 1);
  expect((await previewGroupSkills('team')).skills).toEqual([
    expect.objectContaining({ uri, server: 'modern' }),
  ]);
});

it('leaves legacy and on-demand STDIO servers as they are', async () => {
  for (const route of ['legacy', 'on-demand', 'unsupported'])
    expect(await listed(route)).toEqual([]);
  // They cannot serve Skills, so they are not reported as unavailable either.
  expect(await previewGroupSkills('unsupported')).toEqual({ skills: [], unavailableServers: [] });
});

it('stops serving the Skills when proxySkills is off', async () => {
  await getServerDao().update('modern', { proxySkills: false });
  try {
    expect((await call('modern', 'skills/list')).error).toBeDefined();
    expect(await listed('team')).toEqual([]);
  } finally {
    await getServerDao().update('modern', { proxySkills: undefined });
  }
});
