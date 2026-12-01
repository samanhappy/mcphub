import { fromJsonSchema, ProtocolError, type Server } from '@modelcontextprotocol/server';
import { getGroupDao } from '../dao/DaoFactory.js';
import type { IGroup, SkillsDeliveryMode } from '../types/index.js';
import { canAccessGroupRoute } from '../utils/groupAccess.js';
import { getGroupLookupName } from '../utils/mcpRouteNames.js';
import { RequestContextService } from './requestContextService.js';
import { getMcpRequestGroup } from '../utils/mcpRequestGroup.js';
import { UserContextService } from './userContextService.js';
import { getDataService } from './services.js';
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

export async function resolveAccessibleSkillGroup(routeGroup?: string): Promise<IGroup | null> {
  const target = resolveLookupTarget(routeGroup);
  if (!target) return null;
  const dao = getGroupDao();
  const group =
    (await dao.findByName(target)) ??
    (/^[a-f0-9-]{36}$/i.test(target) ? await dao.findById(target) : null);
  const user = UserContextService.getInstance().getCurrentUser();
  if (
    !group ||
    ((group.visibility === 'private' || group.visibility === 'group') && !user) ||
    !canAccessGroupRoute(group, user ?? undefined)
  ) {
    return null;
  }
  return group;
}

export async function getGroupSkillsDelivery(routeGroup?: string): Promise<SkillsDeliveryMode> {
  const group = await resolveAccessibleSkillGroup(routeGroup);
  return group?.skillsDelivery ?? 'native';
}

export function canServeNativeSkills(mode?: SkillsDeliveryMode): boolean {
  return (
    mode !== 'off' &&
    mode !== 'tools' &&
    skillsAvailable() &&
    RequestContextService.getInstance().getRequestContext()?.stateless === true
  );
}

export function clientCanUseNativeSkills(mode: SkillsDeliveryMode): boolean {
  if (!canServeNativeSkills(mode)) return false;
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
  if (!skillsAvailable()) return () => false;
  const target = resolveLookupTarget(routeGroup);
  if (!target) return (skill) => skill.enabled && skill.global && canUserSeeSkill(skill);
  const group = await resolveAccessibleSkillGroup(routeGroup);
  if (!group || group.skillsDelivery === 'off') return () => false;
  if (options?.allowNativeOnly && group.skillsDelivery === 'tools') {
    return () => false;
  }
  return (skill) => skill.enabled && skill.groupIds.includes(group.id) && canUserSeeSkill(skill);
}

async function getVisibleSnapshot(uri: string) {
  const allowed = await getPublicationFilter(undefined, { allowNativeOnly: true });
  const snapshot = findSkillSnapshot(uri);
  if (!snapshot || !allowed(snapshot.skill)) throw unknownSkill();
  return snapshot;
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

export function registerSkillHandlers(server: Server) {
  server.registerCapabilities({ extensions: { [SKILLS_EXTENSION_ID]: { directoryRead: true } } });
  server.setRequestHandler('skills/list', { params: listParams }, async ({ cursor }) => {
    const allowed = await getPublicationFilter(undefined, { allowNativeOnly: true });
    const entries = listSkillSnapshots((snapshot) =>
      allowed(snapshot.skill) ? snapshot.entries.map((entry) => ({ snapshot, entry })) : [],
    )
      .flat()
      .filter(({ entry }) => !cursor || entry.uri > cursor)
      .sort((a, b) => (a.entry.uri < b.entry.uri ? -1 : 1));
    const skills = entries
      .slice(0, 20)
      .map(({ snapshot, entry }) => describeSkillEntry(snapshot, entry));
    return {
      resultType: 'complete',
      skills,
      ...(entries.length > skills.length ? { nextCursor: skills[skills.length - 1].uri } : {}),
      ...cache,
    };
  });
  server.setRequestHandler('skills/get', { params: getParams }, async ({ uri }) => {
    const snapshot = await getVisibleSnapshot(uri);
    const skill = snapshot.entries.find((entry) => entry.uri === uri);
    if (!skill) throw unknownSkill();
    return { resultType: 'complete', skill: describeSkillEntry(snapshot, skill), ...cache };
  });
  server.setRequestHandler(
    'resources/directory/read',
    { params: directoryReadParams },
    async ({ uri, cursor }) => {
      const snapshot = await getVisibleSnapshot(uri);
      const all = listSkillDirectory(snapshot, uri);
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

export async function readHostedSkillResource(uri: string) {
  const snapshot = await getVisibleSnapshot(uri);
  const file = readSkillFile(snapshot, uri);
  if (!file) throw unknownSkill();
  return { contents: [file], ...cache };
}
