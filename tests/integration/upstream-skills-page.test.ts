jest.mock('openid-client', () => ({}));

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { LegacyMcpClient } from '../../src/clients/legacyMcpClient.js';
import { getServerDao, JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import {
  listAccessibleUpstreamSkills,
  previewAccessibleUpstreamSkillFile,
} from '../../src/controllers/upstreamSkillController.js';
import { setServerInfosForTest } from '../../src/services/mcpService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import type { ServerInfo } from '../../src/types/index.js';

const extension = 'io.modelcontextprotocol/skills';
const cache = { ttlMs: 0, cacheScope: 'private' as const };

const app = express();
app.use(express.json());
for (const [route, handler] of [
  ['/api/skills/upstream', listAccessibleUpstreamSkills],
  ['/api/skills/upstream/file', previewAccessibleUpstreamSkillFile],
] as const) {
  app.get(
    route,
    (req, _res, next) => {
      const username = req.get('X-Test-User') ?? 'admin';
      const user = { username, password: 'unused', isAdmin: username === 'admin' };
      UserContextService.getInstance().runWithContext(() => next(), user);
    },
    handler,
  );
}

type File = { uri: string; text: string };
type Skill = {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: 'dynamic' | Array<{ uri: string; size: number; digest: string }>;
};

const skillOf = (root: string, description: string, files: File[]): Skill => ({
  uri: `${root}/SKILL.md`,
  frontmatter: { name: root.split('/').pop()!, description },
  resources: files.map(({ uri, text }) => ({
    uri,
    size: Buffer.byteLength(text),
    digest: 'sha256:' + createHash('sha256').update(text).digest('hex'),
  })),
});

/** An in-process upstream whose catalog each test can change. */
class Upstream {
  readonly files = new Map<string, string>();
  readonly requests: string[] = [];
  skills: Skill[] = [];
  failure?: () => Promise<never>;
  info!: ServerInfo;
  private client!: LegacyMcpClient;
  private handler!: ReturnType<typeof createMcpHandler>;

  constructor(readonly name: string) {}

  addSkill(root: string, description: string, extra: Record<string, string> = {}) {
    const files = Object.entries({ 'SKILL.md': `# ${description}`, ...extra }).map(
      ([file, text]) => ({ uri: `${root}/${file}`, text }),
    );
    for (const { uri, text } of files) this.files.set(uri, text);
    const skill = skillOf(root, description, files);
    this.skills.push(skill);
    return skill;
  }

  async start() {
    this.handler = createMcpHandler(async () => {
      const upstream = new Server(
        { name: this.name, version: '1' },
        { capabilities: { tools: {}, resources: {}, extensions: { [extension]: {} } } },
      );
      const guard = async (entry: string) => {
        this.requests.push(entry);
        if (this.failure) await this.failure();
      };
      upstream.setRequestHandler('tools/list', async () => ({ tools: [], ...cache }));
      upstream.setRequestHandler('resources/list', async () => ({ resources: [], ...cache }));
      upstream.setRequestHandler(
        'skills/list',
        { params: z.object({ cursor: z.string().optional() }).optional() },
        async () => {
          await guard('skills/list');
          return { skills: this.skills, ...cache };
        },
      );
      upstream.setRequestHandler(
        'skills/get',
        { params: z.object({ uri: z.string() }) },
        async ({ uri }) => {
          await guard(`skills/get ${uri}`);
          const skill = this.skills.find((entry) => entry.uri === uri);
          if (!skill) throw new Error('Unknown Skill');
          return { skill, ...cache };
        },
      );
      upstream.setRequestHandler('resources/read', async ({ params: { uri } }) => {
        await guard(`resources/read ${uri}`);
        const text = this.files.get(uri);
        if (text === undefined) throw new Error('Unknown resource');
        return { contents: [{ uri, text }], ...cache };
      });
      return upstream;
    });
    this.client = new LegacyMcpClient(
      { name: 'proxy', version: '1' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const url = `https://${this.name}.example.org/mcp`;
    const config = await getServerDao().create({
      name: this.name,
      owner: 'admin',
      visibility: 'public',
      enabled: true,
      type: 'streamable-http',
      url,
    });
    await this.client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        fetch: async (input, init) => this.handler.fetch(new Request(input, init)),
      }),
    );
    this.info = {
      name: this.name,
      config,
      client: this.client,
      status: 'connected',
      enabled: true,
      visibility: 'public',
      tools: [],
      resources: [],
      prompts: [],
    } as unknown as ServerInfo;
  }

  async stop() {
    await this.client?.close();
    await this.handler?.close();
    await getServerDao().delete(this.name);
  }
}

let server: ReturnType<typeof app.listen>;
let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;
const alphaRoot = 'skill://alpha/deploy';
const betaRoot = 'skill://beta/review';
let alpha: Upstream;
let beta: Upstream;

const listing = async (user = 'admin') =>
  (await request(server).get('/api/skills/upstream').set('X-Test-User', user)).body;
const preview = (query: Record<string, string>, user = 'admin') =>
  request(server).get('/api/skills/upstream/file').query(query).set('X-Test-User', user);

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-upstream-skills-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({ mcpServers: {}, users: [], groups: [], bearerKeys: [] }),
  );
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(directory, { recursive: true, force: true });
  if (previousPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = previousPath;
});

beforeEach(async () => {
  jest.spyOn(process, 'cwd').mockReturnValue(directory);
  alpha = new Upstream('alpha');
  beta = new Upstream('beta');
  alpha.addSkill(alphaRoot, 'Deploy', { 'steps.txt': 'alpha steps' });
  beta.addSkill(betaRoot, 'Review', { 'rules.txt': 'beta rules' });
  await alpha.start();
  await beta.start();
  setServerInfosForTest([alpha.info, beta.info]);
});

afterEach(async () => {
  jest.restoreAllMocks();
  setServerInfosForTest([]);
  await alpha.stop();
  await beta.stop();
  fs.rmSync(path.join(directory, 'data'), { recursive: true, force: true });
});

it('lists the Skills of every accessible server with its source and files', async () => {
  expect(await listing()).toEqual({
    success: true,
    data: {
      skills: [
        {
          uri: `${alphaRoot}/SKILL.md`,
          name: 'deploy',
          description: 'Deploy',
          server: 'alpha',
          files: [
            { path: 'SKILL.md', size: 8 },
            { path: 'steps.txt', size: 11 },
          ],
        },
        {
          uri: `${betaRoot}/SKILL.md`,
          name: 'review',
          description: 'Review',
          server: 'beta',
          files: [
            { path: 'SKILL.md', size: 8 },
            { path: 'rules.txt', size: 10 },
          ],
        },
      ],
      unavailableServers: [],
    },
  });
});

it('previews SKILL.md and a supporting file of the server that published it', async () => {
  const manifest = await preview({
    server: 'alpha',
    skill: `${alphaRoot}/SKILL.md`,
    path: 'SKILL.md',
  });
  expect(manifest.body).toEqual({ success: true, data: { kind: 'text', text: '# Deploy' } });
  const file = await preview({
    server: 'alpha',
    skill: `${alphaRoot}/SKILL.md`,
    path: 'steps.txt',
  });
  expect(file.body).toEqual({ success: true, data: { kind: 'text', text: 'alpha steps' } });
  // The other server never receives a request for a file it does not publish.
  expect(beta.requests).not.toContain(`resources/read ${alphaRoot}/steps.txt`);
});

it('keeps a repeated Skill URI with the server that serves it', async () => {
  const shared = 'skill://shared/style';
  alpha.addSkill(shared, 'Alpha style');
  beta.addSkill(shared, 'Beta style', { 'beta.txt': 'beta only' });
  expect((await listing()).data.skills).toContainEqual({
    uri: `${shared}/SKILL.md`,
    name: 'style',
    description: 'Alpha style',
    server: 'alpha',
    alsoProvidedBy: ['beta'],
    files: [{ path: 'SKILL.md', size: 13 }],
  });
  expect(
    (await preview({ server: 'alpha', skill: `${shared}/SKILL.md`, path: 'SKILL.md' })).body.data,
  ).toEqual({ kind: 'text', text: '# Alpha style' });
  expect(
    (await preview({ server: 'alpha', skill: `${shared}/SKILL.md`, path: 'beta.txt' })).body,
  ).toMatchObject({ success: false });
});

it.each([
  ['an unknown server', { server: 'missing', skill: `${alphaRoot}/SKILL.md`, path: 'SKILL.md' }],
  [
    'a server that cannot proxy Skills',
    { server: 'beta', skill: `${betaRoot}/SKILL.md`, path: '../x' },
  ],
  ['an unpublished file', { server: 'alpha', skill: `${alphaRoot}/SKILL.md`, path: 'other.txt' }],
])('refuses %s', async (_label, query) => {
  expect((await preview(query)).status).toBe(404);
});

it('rejects a file path that leaves the Skill', async () => {
  const response = await preview({
    server: 'alpha',
    skill: `${alphaRoot}/SKILL.md`,
    path: '../beta/SKILL.md',
  });
  expect(response.status).toBe(404);
  expect(alpha.requests).toEqual([]);
});

it('reports a changed file instead of reading it another way', async () => {
  alpha.files.set(`${alphaRoot}/steps.txt`, 'tampered');
  expect(
    (await preview({ server: 'alpha', skill: `${alphaRoot}/SKILL.md`, path: 'steps.txt' })).status,
  ).toBe(404);
});

it('marks oversized files instead of returning them', async () => {
  const big = 'x'.repeat(600 * 1024);
  alpha.files.set(`${alphaRoot}/big.txt`, big);
  alpha.skills[0].resources = [
    ...(alpha.skills[0].resources as Array<{ uri: string; size: number; digest: string }>),
    {
      uri: `${alphaRoot}/big.txt`,
      size: Buffer.byteLength(big),
      digest: 'sha256:' + createHash('sha256').update(big).digest('hex'),
    },
  ];
  expect(
    (await preview({ server: 'alpha', skill: `${alphaRoot}/SKILL.md`, path: 'big.txt' })).body.data,
  ).toEqual({ kind: 'too-large' });
});

it('keeps serving the other servers when one is offline or failing', async () => {
  alpha.info.status = 'disconnected';
  expect((await listing()).data).toEqual({
    skills: [expect.objectContaining({ server: 'beta' })],
    unavailableServers: ['alpha'],
  });
  alpha.info.status = 'connected';
  alpha.failure = async () => {
    throw new Error('upstream down');
  };
  expect((await listing()).data.unavailableServers).toEqual(['alpha']);
  expect(
    (await preview({ server: 'beta', skill: `${betaRoot}/SKILL.md`, path: 'SKILL.md' })).body.data,
  ).toEqual({ kind: 'text', text: '# Review' });
});

it('follows the proxySkills switch and the server type', async () => {
  await getServerDao().update('alpha', { proxySkills: false });
  expect((await listing()).data.skills).toEqual([expect.objectContaining({ server: 'beta' })]);
  await getServerDao().update('alpha', { proxySkills: undefined });
  Object.assign(alpha.info.config, { type: 'sse' });
  expect((await listing()).data.skills).toEqual([expect.objectContaining({ server: 'beta' })]);
  expect(
    (await preview({ server: 'alpha', skill: `${alphaRoot}/SKILL.md`, path: 'SKILL.md' })).status,
  ).toBe(404);
});

it('hides servers the user cannot see', async () => {
  alpha.info.visibility = 'private';
  alpha.info.owner = 'admin';
  expect((await listing('bob')).data).toEqual({
    skills: [expect.objectContaining({ server: 'beta' })],
    unavailableServers: [],
  });
  expect(
    (await preview({ server: 'alpha', skill: `${alphaRoot}/SKILL.md`, path: 'SKILL.md' }, 'bob'))
      .status,
  ).toBe(404);
});
