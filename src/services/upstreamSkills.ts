import { createHash } from 'node:crypto';
import { ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { hasConnectionRelevantChange } from '../utils/connectionRelevantConfig.js';
import { expandServerConfig } from './serverConfigEnvironment.js';
import { getServerDao } from '../dao/index.js';
import type { ServerInfo } from '../types/index.js';
import { MAX_SKILL_BYTES, MAX_SKILL_FILES } from './hostedSkillCatalog.js';
import { getContentPolicy } from './mcpContentPolicy.js';
import { requiresRequestCredentials } from './requestScopedRuntime.js';

const uri = z.string().min(1).max(16384);
const file = z.object({
  uri,
  size: z.number().int().nonnegative().max(MAX_SKILL_BYTES),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
const skill = z
  .looseObject({
    uri: uri.endsWith('/SKILL.md'),
    frontmatter: z.looseObject({ name: z.string(), description: z.string() }),
    resources: z.union([z.literal('dynamic'), z.array(file).max(MAX_SKILL_FILES)]),
  })
  .refine((entry) => {
    if (entry.resources === 'dynamic') return true;
    const prefix = entry.uri.slice(0, -'SKILL.md'.length);
    const names = new Set(entry.resources.map((item) => item.uri));
    return (
      names.has(entry.uri) &&
      names.size === entry.resources.length &&
      entry.resources.every((item) => item.uri.startsWith(prefix)) &&
      entry.resources.reduce((sum, item) => sum + item.size, 0) <= MAX_SKILL_BYTES
    );
  });
const listing = z.object({ skills: z.array(skill), nextCursor: z.string().optional() });
const directory = z.object({
  resources: z.array(z.looseObject({ uri, name: z.string() })),
  nextCursor: z.string().optional(),
});
const unavailable = () => new ProtocolError(-32602, 'Unknown Skill or resource');
const cache = { ttlMs: 0, cacheScope: 'private' as const };

// Built for a single stateless request, after route and bearer filtering. Never
// retain a manifest or a URI-to-server mapping across callers.
export async function upstreamSkills(info: ServerInfo, extension: string) {
  const { client, config, name } = info;
  if (
    !client ||
    !config?.id ||
    config.proxySkills === false ||
    config.type !== 'streamable-http' ||
    info.status !== 'connected' ||
    requiresRequestCredentials(config) ||
    config.perSessionClient ||
    config.passthroughHeaders?.length ||
    client.getProtocolEra() !== 'modern'
  )
    return;
  const capabilities = client.getServerCapabilities();
  const advertised = capabilities?.extensions?.[extension];
  if (!capabilities?.resources || !advertised || typeof advertised !== 'object') return;
  const current = await getServerDao().findById(name);
  if (
    !current ||
    current.proxySkills === false ||
    current.enabled === false ||
    current.id !== config.id ||
    current.owner !== config.owner ||
    hasConnectionRelevantChange(await expandServerConfig(current), config)
  )
    return;
  const policy = await getContentPolicy(name);
  const allowed = async (action: 'resource.discover' | 'resource.read', target: string) =>
    current.resources?.[target]?.enabled !== false &&
    (await policy.authorize(action, { serverName: name, name: target }));
  const visible = async (entry: z.infer<typeof skill>) => {
    const files = entry.resources === 'dynamic' ? [entry] : entry.resources;
    for (const item of files) if (!(await allowed('resource.discover', item.uri))) return false;
    return true;
  };
  const list = async (cursor?: string) => {
    const page = await client.request(
      { method: 'skills/list', params: cursor === undefined ? {} : { cursor } },
      listing,
    );
    const skills = [];
    for (const entry of page.skills) if (await visible(entry)) skills.push(entry);
    return { ...page, skills, ...cache };
  };
  const get = async (target: string) => {
    if (!(await allowed('resource.read', target))) throw unavailable();
    const result = await client.request(
      { method: 'skills/get', params: { uri: target } },
      z.object({ skill }),
    );
    if (result.skill.uri !== target || !(await visible(result.skill))) throw unavailable();
    return { ...result, ...cache };
  };
  // A supporting file need not appear in resources/list. Only a published
  // manifest can authorize this additional path to resources/read.
  async function find(target: string, isDirectory = false) {
    let cursor: string | undefined;
    const visited = new Set<string>();
    for (let page = 0; page < 32; page++) {
      const result = await list(cursor);
      for (const entry of result.skills) {
        const root = entry.uri.slice(0, -'/SKILL.md'.length);
        if (isDirectory) {
          if (
            target === root ||
            (target.startsWith(root + '/') &&
              entry.resources !== 'dynamic' &&
              entry.resources.some((item) => item.uri.startsWith(target + '/')))
          )
            return entry;
        } else if (
          entry.uri === target ||
          (entry.resources !== 'dynamic' && entry.resources.some((item) => item.uri === target))
        )
          return entry;
      }
      cursor = result.nextCursor;
      if (!cursor) return;
      if (visited.has(cursor)) throw unavailable();
      visited.add(cursor);
    }
    throw unavailable();
  }
  return {
    list,
    get,
    directoryRead: 'directoryRead' in advertised && advertised.directoryRead === true,
    async readDirectory(target: string, cursor?: string) {
      if (!(await allowed('resource.read', target))) throw unavailable();
      const entry = await find(target, true);
      if (!entry) throw unavailable();
      const page = await client.request(
        { method: 'resources/directory/read', params: { uri: target, cursor } },
        directory,
      );
      const resources = [];
      for (const item of page.resources) {
        if (!item.uri.startsWith(target + '/')) continue;
        if (
          entry.resources !== 'dynamic' &&
          !entry.resources.some(
            (file) => file.uri === item.uri || file.uri.startsWith(item.uri + '/'),
          )
        )
          continue;
        if (await allowed('resource.discover', item.uri)) resources.push(item);
      }
      return { ...page, resources, ...cache };
    },
    async read(target: string) {
      if (!(await allowed('resource.read', target))) throw unavailable();
      // A catalog failure grants no access. Only the ordinary resource handler
      // may still authorize the URI. Never fall back after a manifest matched.
      const entry = await find(target).catch(() => undefined);
      if (!entry) return;
      const { contents } = await client.readResource({ uri: target }, { cacheMode: 'bypass' });
      const content = contents[0];
      if (contents.length !== 1 || content.uri !== target) throw unavailable();
      if (entry.resources !== 'dynamic') {
        const expected = entry.resources.find((item) => item.uri === target);
        const bytes =
          'text' in content ? Buffer.from(content.text) : Buffer.from(content.blob, 'base64');
        if (
          !expected ||
          expected.size !== bytes.length ||
          expected.digest !== 'sha256:' + createHash('sha256').update(bytes).digest('hex')
        )
          throw new ProtocolError(-32603, 'Upstream Skill file integrity check failed');
      }
      return { contents, ...cache };
    },
  };
}
export type UpstreamSkills = NonNullable<Awaited<ReturnType<typeof upstreamSkills>>>;
