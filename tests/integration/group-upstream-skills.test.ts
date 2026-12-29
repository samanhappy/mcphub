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
import {
  getGroupDao,
  getServerDao,
  JsonFileDaoFactory,
  setDaoFactory,
} from '../../src/dao/DaoFactory.js';
import { getGroupSkills } from '../../src/controllers/hostedSkillController.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import {
  registerAuthorizationEvaluator,
  type AuthorizationRequest,
} from '../../src/services/authorization/index.js';
import { buildSkillSnapshot } from '../../src/services/hostedSkillCatalog.js';
import { setServerInfosForTest } from '../../src/services/mcpService.js';
import { closeModernMcpHandler, handleMcpPostRequest } from '../../src/services/sseService.js';
import { UserContextService } from '../../src/services/userContextService.js';
import { MCPHUB_INSTANCE_CAPABILITIES } from '../../src/utils/mcpHubIdentity.js';
import type { IGroupServerConfig, ServerInfo } from '../../src/types/index.js';

const extension = 'io.modelcontextprotocol/skills';
const cache = { ttlMs: 0, cacheScope: 'private' as const };
const team = '11111111-1111-4111-8111-111111111111';
const hostedId = '33333333-3333-4333-8333-333333333333';
const token = 'public-key';

const app = express();
app.use(express.json());
app.post('/mcp/:group?', sseUserContextMiddleware, handleMcpPostRequest);
app.get(
  '/api/groups/:id/skills',
  (req, _res, next) => {
    const username = req.get('X-Test-User') ?? 'admin';
    const user = { username, password: 'unused', isAdmin: username === 'admin' };
    UserContextService.getInstance().runWithContext(() => next(), user);
  },
  getGroupSkills,
);
let server: ReturnType<typeof app.listen>;
let directory: string;
const previousPath = process.env.MCPHUB_SETTING_PATH;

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

/** An in-process upstream whose catalog and behavior each test can change. */
class Upstream {
  readonly files = new Map<string, string>();
  readonly requests: string[] = [];
  skills: Skill[] = [];
  /** Served by skills/get without appearing in skills/list. */
  unlisted: Skill[] = [];
  /** Listed in resources/list. */
  ordinary: Array<{ uri: string; name: string }> = [];
  pageSize = 100;
  directoryRead = false;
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
        {
          capabilities: {
            tools: {},
            resources: {},
            extensions: { [extension]: { directoryRead: this.directoryRead } },
          },
        },
      );
      const guard = async (entry: string) => {
        this.requests.push(entry);
        if (this.failure) await this.failure();
      };
      upstream.setRequestHandler('tools/list', async () => ({ tools: [], ...cache }));
      upstream.setRequestHandler('resources/list', async () => ({
        resources: this.ordinary,
        ...cache,
      }));
      upstream.setRequestHandler(
        'skills/list',
        { params: z.object({ cursor: z.string().optional() }).optional() },
        async (params) => {
          await guard('skills/list');
          const start = Number(params?.cursor ?? 0);
          const end = start + this.pageSize;
          return {
            skills: this.skills.slice(start, end),
            ...(end < this.skills.length ? { nextCursor: String(end) } : {}),
            ...cache,
          };
        },
      );
      upstream.setRequestHandler(
        'skills/get',
        { params: z.object({ uri: z.string() }) },
        async ({ uri }) => {
          await guard(`skills/get ${uri}`);
          const skill = [...this.skills, ...this.unlisted].find((entry) => entry.uri === uri);
          if (!skill) throw new Error('Unknown Skill');
          return { skill, ...cache };
        },
      );
      if (this.directoryRead) {
        upstream.setRequestHandler(
          'resources/directory/read',
          { params: z.object({ uri: z.string() }) },
          async ({ uri }) => ({
            resources: [...this.files.keys()]
              .filter((file) => file.startsWith(`${uri}/`))
              .map((file) => ({ uri: file, name: file.split('/').pop()! })),
            ...cache,
          }),
        );
      }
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

const call = (
  method: string,
  params: Record<string, unknown> = {},
  route = '/mcp/team',
  extensions: Record<string, unknown> = { [extension]: {} },
) =>
  request(server)
    .post(route)
    .set('Authorization', `Bearer ${token}`)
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
          'io.modelcontextprotocol/clientInfo': { name: 'group-skills-test', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': { extensions },
        },
      },
    });
const listed = async (route?: string): Promise<Skill[]> =>
  (await call('skills/list', {}, route).expect(200)).body.result.skills;
const listedUris = async () => (await listed()).map(({ uri }) => uri);
// The ordinary resource handler reports a missing resource as text content.
const readText = async (uri: string) => {
  const text = (await call('resources/read', { uri })).body.result?.contents[0].text;
  return text?.includes(`Resource not found: ${uri}`) ? undefined : text;
};

const previewOf = async (user = 'admin') =>
  (await request(server).get(`/api/groups/${team}/skills`).set('X-Test-User', user).expect(200))
    .body.data;

const alphaRoot = 'skill://alpha/deploy';
const betaRoot = 'skill://beta/review';
let alpha: Upstream;
let beta: Upstream;

const publish = async (
  servers: Array<string | IGroupServerConfig> = ['alpha', 'beta'],
  extra: Record<string, unknown> = {},
) => {
  await getGroupDao().update(team, { servers: servers as IGroupServerConfig[], ...extra });
};

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-group-skills-'));
  process.env.MCPHUB_SETTING_PATH = path.join(directory, 'settings.json');
  fs.writeFileSync(
    process.env.MCPHUB_SETTING_PATH,
    JSON.stringify({
      mcpServers: {},
      users: [],
      groups: [{ id: team, name: 'team', owner: 'admin', visibility: 'public', servers: [] }],
      bearerKeys: [
        { id: 'public', name: 'public', token, kind: 'system', enabled: true, accessType: 'all' },
      ],
      systemConfig: { routing: { enableBearerAuth: true }, oauthServer: { enabled: false } },
    }),
  );
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());
  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
});

afterAll(async () => {
  await closeModernMcpHandler();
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
  await publish();
});

afterEach(async () => {
  jest.restoreAllMocks();
  setServerInfosForTest([]);
  await alpha.stop();
  await beta.stop();
  await publish([], { skillsDelivery: 'native' });
  fs.rmSync(path.join(directory, 'data'), { recursive: true, force: true });
});

const hostSkill = () => {
  const { contents, ...snapshot } = buildSkillSnapshot(
    'hosted-guide',
    { type: 'directory' },
    [
      {
        path: 'SKILL.md',
        bytes: Buffer.from('---\nname: hosted-guide\ndescription: Hosted\n---\nHosted body'),
      },
    ],
    hostedId,
  );
  Object.assign(snapshot.skill, { enabled: true, groupIds: [team] });
  const target = path.join(directory, 'data', 'skills', 'hosted-guide');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'SKILL.md'), contents[0]);
  fs.writeFileSync(path.join(target, '.mcphub.json'), JSON.stringify(snapshot));
  return `skill://mcphub/${hostedId}/hosted-guide`;
};

it('lists and reads the Skills of every member server on a group route', async () => {
  expect(await listed()).toEqual([alpha.skills[0], beta.skills[0]]);
  expect(await listed(`/mcp/${team}`)).toHaveLength(2);
  expect(
    (await call('skills/get', { uri: `${betaRoot}/SKILL.md` })).body.result.skill,
  ).toEqual(beta.skills[0]);
  expect(await readText(`${alphaRoot}/SKILL.md`)).toBe('# Deploy');
  expect(await readText(`${betaRoot}/rules.txt`)).toBe('beta rules');
  // A file goes only to the server that published it.
  expect(alpha.requests).not.toContain(`resources/read ${betaRoot}/rules.txt`);
  expect((await call('skills/get', { uri: 'skill://none/SKILL.md' })).body.error).toBeDefined();
});

it('serves a group with one member server', async () => {
  await publish(['beta']);
  expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
  expect(await readText(`${betaRoot}/rules.txt`)).toBe('beta rules');
  expect(await readText(`${alphaRoot}/SKILL.md`)).toBeUndefined();
});

it('leaves clients without the Skills extension on the existing group behavior', async () => {
  const response = await call('skills/list', {}, '/mcp/team', {});
  expect(response.body.result.skills).toEqual([]);
  expect(alpha.requests).toEqual([]);
});

it('gets a Skill that its server does not list', async () => {
  const skill = skillOf('skill://beta/by-request', 'By request', []);
  beta.unlisted.push({ ...skill, resources: 'dynamic' });
  expect((await call('skills/get', { uri: skill.uri })).body.result.skill.uri).toBe(skill.uri);
});

it('does not ask a member whose group selection excludes the Skill', async () => {
  const unlisted = (root: string) => {
    const skill: Skill = { ...skillOf(root, 'By request', []), resources: 'dynamic' };
    return skill;
  };
  const byRequest = unlisted('skill://beta/by-request');
  beta.unlisted.push(byRequest);
  await publish([{ name: 'alpha', resources: [] }, 'beta']);
  expect((await call('skills/get', { uri: byRequest.uri })).body.result.skill.uri).toBe(
    byRequest.uri,
  );
  expect(alpha.requests).not.toContain(`skills/get ${byRequest.uri}`);

  // A selected Skill is still found when its server does not list it.
  const selected = unlisted('skill://alpha/by-request');
  alpha.unlisted.push(selected);
  await publish([{ name: 'alpha', resources: [selected.uri] }, 'beta']);
  expect((await call('skills/get', { uri: selected.uri })).body.result.skill.uri).toBe(
    selected.uri,
  );
});

it('honors proxySkills and per-resource switches of each server', async () => {
  await getServerDao().update('alpha', { proxySkills: false });
  expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
  await getServerDao().update('alpha', { proxySkills: undefined });
  alpha.addSkill('skill://alpha/rollback', 'Rollback');
  await getServerDao().update('alpha', {
    resources: { [`${alphaRoot}/SKILL.md`]: { enabled: false } },
  });
  expect(await listedUris()).toEqual(['skill://alpha/rollback/SKILL.md', `${betaRoot}/SKILL.md`]);
  expect(await readText(`${alphaRoot}/SKILL.md`)).toBeUndefined();
  expect(await readText(`${alphaRoot}/steps.txt`)).toBeUndefined();
  expect(
    (await call('skills/get', { uri: `${alphaRoot}/SKILL.md` })).body.error,
  ).toBeDefined();
  expect(await readText('skill://alpha/rollback/SKILL.md')).toBe('# Rollback');
});

it('limits Skills to the resources selected for the group', async () => {
  alpha.addSkill('skill://alpha/rollback', 'Rollback', { 'undo.txt': 'undo' });
  await publish([{ name: 'alpha', resources: ['skill://alpha/rollback/SKILL.md'] }, 'beta']);
  expect(await listedUris()).toEqual(['skill://alpha/rollback/SKILL.md', `${betaRoot}/SKILL.md`]);
  // Selecting a Skill's SKILL.md selects the files in its manifest.
  expect(await readText('skill://alpha/rollback/undo.txt')).toBe('undo');
  expect(await readText(`${alphaRoot}/steps.txt`)).toBeUndefined();
  expect(
    (await call('skills/get', { uri: `${alphaRoot}/SKILL.md` })).body.error,
  ).toBeDefined();
  await publish([{ name: 'alpha', resources: [] }, 'beta']);
  expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
});

it('limits Skills to those selected for the server', async () => {
  const rollback = 'skill://alpha/rollback';
  alpha.addSkill(rollback, 'Rollback', { 'undo.txt': 'undo' });
  await publish([{ name: 'alpha', skills: [`${alphaRoot}/SKILL.md`] }, 'beta']);
  expect(await listedUris()).toEqual([`${alphaRoot}/SKILL.md`, `${betaRoot}/SKILL.md`]);
  expect(await readText(`${alphaRoot}/steps.txt`)).toBe('alpha steps');
  // The server never receives a request for a deselected Skill or its files.
  expect((await call('skills/get', { uri: `${rollback}/SKILL.md` })).body.error).toBeDefined();
  expect(await readText(`${rollback}/undo.txt`)).toBeUndefined();
  expect(alpha.requests.filter((entry) => entry.includes(rollback))).toEqual([]);

  // Groups saved before this field existed keep serving every Skill.
  await publish([{ name: 'alpha', skills: 'all' }, 'beta']);
  expect(await listed()).toHaveLength(3);
  await publish();
  expect(await listed()).toHaveLength(3);
});

it('serves a Skill only if both the Skill and the resource selection allow it', async () => {
  const rollback = 'skill://alpha/rollback/SKILL.md';
  alpha.addSkill('skill://alpha/rollback', 'Rollback');
  const deploy = `${alphaRoot}/SKILL.md`;
  await publish([{ name: 'alpha', skills: [deploy], resources: [rollback] }]);
  expect(await listedUris()).toEqual([]);
  await publish([{ name: 'alpha', skills: [deploy], resources: [deploy, rollback] }]);
  expect(await listedUris()).toEqual([deploy]);
});

it.each([
  ['the server lists no resources', [], [`${alphaRoot}/SKILL.md`]],
  [
    'only some resources are selected',
    [{ uri: 'docs://alpha/notes', name: 'notes' }],
    ['docs://alpha/notes', `${alphaRoot}/SKILL.md`],
  ],
  ['all resources are selected', [{ uri: 'docs://alpha/notes', name: 'notes' }], 'all'],
] as const)(
  'serves an allowed Skill that is not a listed resource: %s',
  async (_n, listing, resources) => {
    alpha.files.set('docs://alpha/notes', 'alpha notes');
    alpha.ordinary = [...listing];
    const skill = `${alphaRoot}/SKILL.md`;
    const selection = typeof resources === 'string' ? resources : [...resources];
    await publish([
      {
        name: 'alpha',
        tools: [],
        prompts: [],
        resources: Array.isArray(selection) ? selection.filter((uri) => uri !== skill) : [],
      },
    ]);
    expect(await listedUris()).toEqual([]);
    await publish([{ name: 'alpha', tools: [], prompts: [], resources: selection }]);
    expect(await listedUris()).toEqual([skill]);
    expect(await readText(skill)).toBe('# Deploy');
    expect(await readText(`${alphaRoot}/steps.txt`)).toBe('alpha steps');
    if (listing.length) expect(await readText('docs://alpha/notes')).toBe('alpha notes');
  },
);

it('serves a shared Skill URI from the first server that has it selected', async () => {
  const root = 'skill://shared/release';
  alpha.addSkill(root, 'From alpha');
  beta.addSkill(root, 'From beta', { 'extra.txt': 'beta only' });
  await publish([{ name: 'alpha', skills: [`${alphaRoot}/SKILL.md`] }, 'beta']);
  expect(await listedUris()).toEqual([
    `${alphaRoot}/SKILL.md`,
    `${betaRoot}/SKILL.md`,
    `${root}/SKILL.md`,
  ]);
  expect(await readText(`${root}/SKILL.md`)).toBe('# From beta');
  expect(await readText(`${root}/extra.txt`)).toBe('beta only');
  expect((await previewOf()).skills[2]).toEqual({
    uri: `${root}/SKILL.md`,
    name: 'release',
    description: 'From beta',
    server: 'beta',
  });
});

it('leaves ordinary resources of a deselected Skill to the resource selection', async () => {
  const file = `${alphaRoot}/steps.txt`;
  alpha.ordinary = [{ uri: file, name: 'steps' }];
  await publish([{ name: 'alpha', skills: [] }, 'beta']);
  expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
  expect(await readText(file)).toBe('alpha steps');
  await publish([{ name: 'alpha', skills: [], resources: [] }, 'beta']);
  expect(await readText(file)).toBeUndefined();
});

it('prefers the files of the server that provides a dynamic Skill', async () => {
  const root = 'skill://shared/release';
  const file = `${root}/notes.txt`;
  alpha.addSkill(root, 'From alpha', { 'notes.txt': 'alpha notes' });
  beta.addSkill(root, 'From beta', { 'notes.txt': 'beta notes' }).resources = 'dynamic';
  alpha.ordinary = beta.ordinary = [{ uri: file, name: 'notes' }];
  await publish([{ name: 'alpha', skills: [`${alphaRoot}/SKILL.md`] }, 'beta']);
  expect(await readText(`${root}/SKILL.md`)).toBe('# From beta');
  expect(await readText(file)).toBe('beta notes');
  // The file of the deselected copy remains an ordinary resource otherwise.
  beta.ordinary = [];
  expect(await readText(file)).toBe('alpha notes');
});

it('does not ask a server that has no Skill selected', async () => {
  await publish([{ name: 'alpha', skills: [] }, 'beta']);
  expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
  expect(alpha.requests).toEqual([]);
  alpha.info.status = 'disconnected';
  expect((await previewOf()).unavailableServers).toEqual([]);
});

it('evaluates content policy against the group', async () => {
  const seen: AuthorizationRequest[] = [];
  const unregister = registerAuthorizationEvaluator({
    id: 'group-skills-test',
    applies: ({ action }) => action.startsWith('resource.'),
    evaluate: async (input) => {
      seen.push(input);
      const allowed = input.resource.serverName !== 'alpha';
      return { allowed, effect: allowed ? 'allow' : 'deny', reason: 'test', mode: 'managed' };
    },
  });
  try {
    expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
  } finally {
    unregister();
  }
  const skillChecks = seen.filter(({ resource }) => resource.name?.startsWith('skill://'));
  expect(skillChecks.length).toBeGreaterThan(0);
  for (const { context } of skillChecks) expect(context.routeGroupId).toBe(team);
});

it('serves a shared Skill URI from the first member server only', async () => {
  const root = 'skill://shared/guide';
  alpha.addSkill(root, 'From alpha');
  beta.addSkill(root, 'From beta', { 'extra.txt': 'beta only' });
  const shared = (await listed()).filter(({ uri }) => uri === `${root}/SKILL.md`);
  expect(shared.map(({ frontmatter }) => frontmatter.description)).toEqual(['From alpha']);
  expect(
    (await call('skills/get', { uri: `${root}/SKILL.md` })).body.result.skill.frontmatter
      .description,
  ).toBe('From alpha');
  expect(await readText(`${root}/SKILL.md`)).toBe('# From alpha');
  // The hidden copy must not contribute files to the visible Skill.
  expect(await readText(`${root}/extra.txt`)).toBeUndefined();

  await getServerDao().update('alpha', {
    resources: { [`${root}/SKILL.md`]: { enabled: false } },
  });
  expect(await readText(`${root}/SKILL.md`)).toBe('# From beta');
  expect(await readText(`${root}/extra.txt`)).toBe('beta only');
});

it.each(['static', 'dynamic'])(
  'does not serve files of a repeated %s Skill as ordinary resources',
  async (manifest) => {
    const root = 'skill://shared/guide';
    const file = `${root}/extra.txt`;
    const unrelated = 'file:///beta/notes.txt';
    alpha.addSkill(root, 'From alpha');
    const copy = beta.addSkill(root, 'From beta', { 'extra.txt': 'beta only' });
    if (manifest === 'dynamic') copy.resources = 'dynamic';
    beta.files.set(unrelated, 'beta notes');
    beta.ordinary = [
      { uri: file, name: 'extra' },
      { uri: unrelated, name: 'notes' },
    ];

    expect(await readText(`${root}/SKILL.md`)).toBe('# From alpha');
    expect(await readText(file)).toBeUndefined();
    expect(beta.requests).not.toContain(`resources/read ${file}`);
    // Only the copy's files are withheld, not the server's other resources.
    expect(await readText(unrelated)).toBe('beta notes');

    // Another member may still serve the same URI as an ordinary resource.
    alpha.files.set(file, 'alpha ordinary');
    alpha.ordinary = [{ uri: file, name: 'extra' }];
    expect(await readText(file)).toBe('alpha ordinary');

    await getServerDao().update('alpha', {
      resources: { [`${root}/SKILL.md`]: { enabled: false }, [file]: { enabled: false } },
    });
    expect(await readText(`${root}/SKILL.md`)).toBe('# From beta');
    expect(await readText(file)).toBe('beta only');
  },
);

it('keeps serving the other servers when one is offline or failing', async () => {
  alpha.info.status = 'disconnected';
  expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
  alpha.info.status = 'connected';
  alpha.failure = async () => {
    throw new Error('upstream down');
  };
  expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
  expect(
    (await call('skills/get', { uri: `${betaRoot}/SKILL.md` })).body.result.skill.uri,
  ).toBe(`${betaRoot}/SKILL.md`);
  expect(await readText(`${betaRoot}/rules.txt`)).toBe('beta rules');
});

it('skips a connection back to the hub itself', async () => {
  const capabilities = alpha.info.client!.getServerCapabilities()!;
  jest
    .spyOn(alpha.info.client!, 'getServerCapabilities')
    .mockReturnValue({ ...capabilities, ...MCPHUB_INSTANCE_CAPABILITIES });
  expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
  expect(alpha.requests).toEqual([]);
});

it('does not wait indefinitely for a server that stops answering', async () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  alpha.failure = async () => {
    await released;
    throw new Error('late');
  };
  const timeout = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('timed out')), 200);
    return controller.signal;
  });
  try {
    expect(await listedUris()).toEqual([`${betaRoot}/SKILL.md`]);
    expect(timeout).toHaveBeenCalled();
  } finally {
    release();
  }
});

it('rejects a changed file instead of reading it another way', async () => {
  alpha.files.set(`${alphaRoot}/steps.txt`, 'tampered');
  alpha.info.resources = [{ uri: `${alphaRoot}/steps.txt`, name: 'steps' }] as never;
  expect((await call('resources/read', { uri: `${alphaRoot}/steps.txt` })).body.error).toBeDefined();
});

it('pages through a large group without gaps or repeats', async () => {
  alpha.pageSize = 7;
  for (let index = 0; index < 30; index++) {
    alpha.addSkill(`skill://alpha/bulk-${String(index).padStart(2, '0')}`, `Bulk ${index}`);
  }
  const uris: string[] = [];
  let cursor: string | undefined;
  do {
    const { result } = (await call('skills/list', cursor ? { cursor } : {}).expect(200)).body;
    uris.push(...result.skills.map(({ uri }: Skill) => uri));
    cursor = result.nextCursor;
  } while (cursor);
  expect(uris).toHaveLength(32);
  expect(new Set(uris).size).toBe(32);
});

it('lists hosted and upstream Skills together and follows the group delivery mode', async () => {
  const hosted = hostSkill();
  expect(await listedUris()).toEqual([
    `${alphaRoot}/SKILL.md`,
    `${betaRoot}/SKILL.md`,
    `${hosted}/SKILL.md`,
  ]);
  expect(await readText(`${hosted}/SKILL.md`)).toContain('Hosted body');
  expect((await call('skills/get', { uri: `${hosted}/SKILL.md` })).body.result.skill.uri).toBe(
    `${hosted}/SKILL.md`,
  );
  expect(
    (await call('resources/directory/read', { uri: hosted })).body.result.resources,
  ).toHaveLength(1);

  await publish(undefined, { skillsDelivery: 'off' });
  await call('skills/list').expect(404);
  expect(await readText(`${alphaRoot}/SKILL.md`)).toBeUndefined();
  await publish(undefined, { skillsDelivery: 'tools' });
  await call('skills/list').expect(404);
  await publish(undefined, { skillsDelivery: 'both' });
  expect(await listed()).toHaveLength(3);
});

it('follows the delivery mode of a private group reached with a system key', async () => {
  await publish(undefined, { visibility: 'private' });
  try {
    expect(await listed()).toHaveLength(2);
    for (const skillsDelivery of ['off', 'tools']) {
      await publish(undefined, { skillsDelivery });
      const response = await call('skills/list');
      expect(response.body.result?.skills ?? []).toEqual([]);
      expect(await readText(`${alphaRoot}/SKILL.md`)).toBeUndefined();
    }
  } finally {
    await publish(undefined, { visibility: 'public' });
  }
});

it('reads directories from the server that owns them', async () => {
  await alpha.stop();
  alpha.directoryRead = true;
  await alpha.start();
  setServerInfosForTest([alpha.info, beta.info]);
  const { result } = (await call('resources/directory/read', { uri: alphaRoot })).body;
  expect(result.resources.map(({ uri }: { uri: string }) => uri)).toEqual([
    `${alphaRoot}/SKILL.md`,
    `${alphaRoot}/steps.txt`,
  ]);
  // beta does not support directory reads.
  expect((await call('resources/directory/read', { uri: betaRoot })).body.error).toBeDefined();
});

it('serves upstream Skills in replica mode, where hosted Skills are unavailable', async () => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    MCPHUB_REPLICA_MODE: 'true',
  });
  try {
    expect(await listed()).toHaveLength(2);
    expect(await readText(`${alphaRoot}/steps.txt`)).toBe('alpha steps');
    const { capabilities } = (await call('server/discover')).body.result;
    expect(capabilities.extensions[extension].directoryRead).toBe(false);
  } finally {
    env.restore();
  }
});

describe('dashboard preview', () => {
  const shared = 'skill://shared/style';

  it('shows the Skills the group endpoint serves and where each one comes from', async () => {
    const hosted = hostSkill();
    alpha.addSkill(shared, 'Alpha style');
    beta.addSkill(shared, 'Beta style');
    const preview = await previewOf();
    expect(preview).toEqual({
      skills: [
        { uri: `${alphaRoot}/SKILL.md`, name: 'deploy', description: 'Deploy', server: 'alpha' },
        { uri: `${betaRoot}/SKILL.md`, name: 'review', description: 'Review', server: 'beta' },
        { uri: `${hosted}/SKILL.md`, name: 'hosted-guide', description: 'Hosted' },
        {
          uri: `${shared}/SKILL.md`,
          name: 'style',
          description: 'Alpha style',
          server: 'alpha',
          alsoProvidedBy: ['beta'],
        },
      ],
      unavailableServers: [],
    });
    expect(preview.skills.map(({ uri }: Skill) => uri)).toEqual(await listedUris());
  });

  it('applies the group selection and the switches of each server', async () => {
    alpha.addSkill(shared, 'Alpha style');
    beta.addSkill(shared, 'Beta style');
    await publish([{ name: 'alpha', resources: [`${alphaRoot}/SKILL.md`] }, 'beta']);
    expect((await previewOf()).skills).toEqual([
      expect.objectContaining({ uri: `${alphaRoot}/SKILL.md`, server: 'alpha' }),
      expect.objectContaining({ uri: `${betaRoot}/SKILL.md`, server: 'beta' }),
      // The excluded copy is not reported either.
      { uri: `${shared}/SKILL.md`, name: 'style', description: 'Beta style', server: 'beta' },
    ]);
    await getServerDao().update('beta', { proxySkills: false });
    const preview = await previewOf();
    expect(preview.skills).toHaveLength(1);
    expect(preview.unavailableServers).toEqual([]);
  });

  it('names the servers whose Skills could not be checked', async () => {
    alpha.failure = async () => {
      throw new Error('upstream failure');
    };
    expect(await previewOf()).toEqual({
      skills: [expect.objectContaining({ server: 'beta' })],
      unavailableServers: ['alpha'],
    });
    beta.info.status = 'disconnected';
    expect(await previewOf()).toEqual({ skills: [], unavailableServers: ['beta', 'alpha'] });
  });

  it.each([
    ['personal OAuth', { oauth: { identityMode: 'personal' } }],
    ['personal credentials', { credentialTemplate: [{ target: 'headers', name: 'X-Key' }] }],
    ['per-session clients', { perSessionClient: true }],
    ['forwarded request headers', { passthroughHeaders: ['x-user'] }],
  ])('does not report a server with %s as unavailable', async (_name, config) => {
    // Such servers never serve Skills, and personal ones have no shared connection.
    Object.assign(beta.info, {
      status: 'disconnected',
      client: undefined,
      config: { ...beta.info.config, ...config },
    });
    expect(await previewOf()).toEqual({
      skills: [expect.objectContaining({ server: 'alpha' })],
      unavailableServers: [],
    });
  });

  it('follows the delivery mode of the group', async () => {
    const hosted = hostSkill();
    await publish(undefined, { skillsDelivery: 'tools' });
    // Upstream Skills are not available through the compatibility tools.
    expect(await previewOf()).toEqual({
      skills: [expect.objectContaining({ uri: `${hosted}/SKILL.md` })],
      unavailableServers: [],
    });
    await publish(undefined, { skillsDelivery: 'off' });
    expect(await previewOf()).toEqual({ skills: [], unavailableServers: [] });
    expect(alpha.requests).toEqual([]);
  });

  it('hides groups and servers that the user cannot access', async () => {
    alpha.addSkill(shared, 'Alpha style');
    beta.addSkill(shared, 'Beta style');
    alpha.info.visibility = 'private';
    alpha.info.owner = 'admin';
    expect(await previewOf('bob')).toEqual({
      skills: [
        expect.objectContaining({ uri: `${betaRoot}/SKILL.md` }),
        { uri: `${shared}/SKILL.md`, name: 'style', description: 'Beta style', server: 'beta' },
      ],
      unavailableServers: [],
    });
    alpha.info.status = 'disconnected';
    expect((await previewOf('bob')).unavailableServers).toEqual([]);
    await publish(undefined, { visibility: 'private' });
    try {
      await request(server)
        .get(`/api/groups/${team}/skills`)
        .set('X-Test-User', 'bob')
        .expect(404);
    } finally {
      await publish(undefined, { visibility: 'public' });
    }
  });
});
