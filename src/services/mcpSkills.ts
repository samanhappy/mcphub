import { fromJsonSchema, ProtocolError, type Server } from '@modelcontextprotocol/server';
import {
  resolvePublicationGroup as resolveAccessibleSkillGroup,
  resolveRouteGroup,
} from './publicationGroup.js';
export { resolveAccessibleSkillGroup };
import type { SkillsDeliveryMode } from '../types/index.js';
import { getGroupLookupName } from '../utils/mcpRouteNames.js';
import { RequestContextService } from './requestContextService.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { UserContextService } from './userContextService.js';
import { getDataService } from './services.js';
import type { UpstreamSkills } from './upstreamSkills.js';
import type { GroupUpstreamSkills } from './groupUpstreamSkills.js';
import type { HostedSkill } from '../types/hostedSkill.js';
import {
  describeSkillEntry,
  findSkillSnapshot,
  listSkillDirectory,
  listSkillSnapshots,
  readSkillFile,
  skillsAvailable,
} from './hostedSkillCatalog.js';

export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

const cache = { ttlMs: 0, cacheScope: 'private' as const };
const unknownSkill = () => new ProtocolError(-32602, 'Unknown Skill or resource');

function resolveLookupTarget(routeGroup?: string): string | undefined {
  return getGroupLookupName(routeGroup ?? getMcpRequestGroup()) || undefined;
}

export async function getGroupSkillsDelivery(routeGroup?: string): Promise<SkillsDeliveryMode> {
  // The route decides which delivery mode is advertised; publications stay gated by
  // the caller's grant on the group.
  const group = await resolveRouteGroup(routeGroup);
  return group?.skillsDelivery ?? 'native';
}

export function canServeNativeSkills(mode?: SkillsDeliveryMode): boolean {
  const context = RequestContextService.getInstance().getRequestContext();
  return (
    mode !== 'off' &&
    mode !== 'tools' &&
    skillsAvailable() &&
    context?.stateless === true &&
    !context.serverScopedKey
  );
}

export function clientCanUseNativeSkills(mode: SkillsDeliveryMode): boolean {
  if (!canServeNativeSkills(mode)) return false;
  return clientAdvertisesSkills();
}

export function clientAdvertisesSkills() {
  const clientCapabilities =
    RequestContextService.getInstance().getRequestContext()?.clientCapabilities;
  if (!clientCapabilities || typeof clientCapabilities !== 'object') return false;
  const extensions = (clientCapabilities as { extensions?: unknown }).extensions;
  if (!extensions || typeof extensions !== 'object') return false;
  return Object.prototype.hasOwnProperty.call(extensions, SKILLS_EXTENSION_ID);
}

const canUserSeeSkill = (skill: HostedSkill): boolean => {
  const user = UserContextService.getInstance().getCurrentUser();
  if (!user || user.isAdmin) return true;
  return getDataService().filterData([skill], user).length > 0;
};

export async function getPublicationFilter(
  routeGroup?: string,
  options?: { allowNativeOnly?: boolean },
): Promise<(skill: HostedSkill) => boolean> {
  if (
    !skillsAvailable() ||
    RequestContextService.getInstance().getRequestContext()?.serverScopedKey
  ) {
    return () => false;
  }
  const target = resolveLookupTarget(routeGroup);
  if (!target) return (skill) => skill.enabled && skill.global && canUserSeeSkill(skill);
  const group = await resolveAccessibleSkillGroup(routeGroup);
  if (!group || group.skillsDelivery === 'off') return () => false;
  if (options?.allowNativeOnly && group.skillsDelivery === 'tools') {
    return () => false;
  }
  // Publication to the group is the grant: a caller authorized for the group reads
  // every enabled Skill published to it, whatever the Skill's own visibility (#1673).
  return (skill) => skill.enabled && skill.groupIds.includes(group.id);
}

async function findVisibleSnapshot(uri: string) {
  if (!skillsAvailable()) return;
  const allowed = await getPublicationFilter(undefined, { allowNativeOnly: true });
  const snapshot = findSkillSnapshot(uri);
  return snapshot && allowed(snapshot.skill) ? snapshot : undefined;
}

async function listVisibleEntries() {
  if (!skillsAvailable()) return [];
  const allowed = await getPublicationFilter(undefined, { allowNativeOnly: true });
  return listSkillSnapshots((snapshot) =>
    allowed(snapshot.skill)
      ? snapshot.entries.map((entry) => ({
          uri: entry.uri,
          describe: () => describeSkillEntry(snapshot, entry),
        }))
      : [],
  ).flat();
}

const listParams = fromJsonSchema<{ cursor?: string }>({
  type: 'object',
  properties: { cursor: { type: 'string', maxLength: 16384 } },
});
const getParams = fromJsonSchema<{ uri: string }>({
  type: 'object',
  properties: { uri: { type: 'string', maxLength: 16384 } },
  required: ['uri'],
});
const directoryReadParams = fromJsonSchema<{ uri: string; cursor?: string }>({
  type: 'object',
  properties: {
    uri: { type: 'string', maxLength: 16384 },
    cursor: { type: 'string', maxLength: 16384 },
  },
  required: ['uri'],
});

export function registerUpstreamSkillHandlers(server: Server, source: UpstreamSkills) {
  server.registerCapabilities({
    extensions: { [SKILLS_EXTENSION_ID]: { directoryRead: source.directoryRead } },
  });
  server.setRequestHandler('skills/list', { params: listParams }, ({ cursor }) =>
    source.list(cursor),
  );
  server.setRequestHandler('skills/get', { params: getParams }, ({ uri }) => source.get(uri));
  if (source.directoryRead)
    server.setRequestHandler(
      'resources/directory/read',
      { params: directoryReadParams },
      ({ uri, cursor }) => source.readDirectory(uri, cursor),
    );
}

/** Serves hosted Skills and, on a group route, the Skills of its member servers. */
export function registerSkillHandlers(server: Server, upstream?: GroupUpstreamSkills) {
  const directoryRead = canServeNativeSkills() || upstream?.directoryRead === true;
  server.registerCapabilities({ extensions: { [SKILLS_EXTENSION_ID]: { directoryRead } } });
  server.setRequestHandler('skills/list', { params: listParams }, async ({ cursor }) => {
    const hosted = await listVisibleEntries();
    const hostedUris = new Set(hosted.map(({ uri }) => uri));
    const proxied = ((await upstream?.list()) ?? [])
      .filter(({ uri }) => !hostedUris.has(uri))
      .map((skill) => ({ uri: skill.uri, describe: () => skill }));
    const entries = [...hosted, ...proxied]
      .filter(({ uri }) => !cursor || uri > cursor)
      .sort((a, b) => (a.uri < b.uri ? -1 : 1));
    const skills = entries.slice(0, 20).map(({ describe }) => describe());
    return {
      resultType: 'complete',
      skills,
      ...(entries.length > skills.length ? { nextCursor: skills[skills.length - 1].uri } : {}),
      ...cache,
    };
  });
  server.setRequestHandler('skills/get', { params: getParams }, async ({ uri }) => {
    const snapshot = await findVisibleSnapshot(uri);
    if (!snapshot && upstream) return upstream.get(uri);
    const skill = snapshot?.entries.find((entry) => entry.uri === uri);
    if (!snapshot || !skill) throw unknownSkill();
    return { resultType: 'complete', skill: describeSkillEntry(snapshot, skill), ...cache };
  });
  if (!directoryRead) return;
  server.setRequestHandler(
    'resources/directory/read',
    { params: directoryReadParams },
    async ({ uri, cursor }) => {
      const snapshot = await findVisibleSnapshot(uri);
      if (!snapshot && upstream) return upstream.readDirectory(uri, cursor);
      const all = snapshot && listSkillDirectory(snapshot, uri);
      if (!all) throw unknownSkill();
      let startIndex = 0;
      if (cursor !== undefined) {
        const cursorIndex = all.findIndex((entry) => entry.uri === cursor);
        if (cursorIndex === -1) {
          throw new ProtocolError(-32602, 'Invalid cursor');
        }
        startIndex = cursorIndex + 1;
      }
      const remaining = all.slice(startIndex);
      const resources = remaining.slice(0, 20);
      return {
        resultType: 'complete',
        resources,
        ...(remaining.length > resources.length
          ? { nextCursor: resources[resources.length - 1].uri }
          : {}),
        ...cache,
      };
    },
  );
}

export async function readHostedSkillResource(uri: string, upstream?: GroupUpstreamSkills) {
  const snapshot = await findVisibleSnapshot(uri);
  // A member server can be another hub, whose Skill URIs have the same form.
  const proxied = snapshot ? undefined : await upstream?.read(uri, async () => undefined);
  if (proxied) return proxied;
  const file = snapshot && readSkillFile(snapshot, uri);
  if (!file) throw unknownSkill();
  return { contents: [file], ...cache };
}
