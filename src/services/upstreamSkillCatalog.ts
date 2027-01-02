import { validateSkillPath } from './hostedSkillCatalog.js';
import { groupUpstreamSkills } from './groupUpstreamSkills.js';
import { SKILLS_EXTENSION_ID } from './mcpSkills.js';
import { canProxySkills, unavailable, upstreamSkills } from './upstreamSkills.js';
import {
  MAX_SKILL_PREVIEW_BYTES,
  type AccessibleSkillPreview,
  type SkillPreview,
} from '../types/hostedSkill.js';
import type { ServerInfo } from '../types/index.js';

const root = (skillUri: string) => skillUri.slice(0, -'SKILL.md'.length);

/**
 * The Skills of every accessible server, as one catalog. Nothing is cached: a server that is
 * offline or slow only removes its own Skills, and a repeated URI stays with the first server.
 */
export const accessibleUpstreamSkills = async (
  infos: ServerInfo[],
): Promise<AccessibleSkillPreview> => {
  const members: Array<{
    name: string;
    source: NonNullable<Awaited<ReturnType<typeof upstreamSkills>>>;
  }> = [];
  const offline: string[] = [];
  for (const info of infos) {
    if (!canProxySkills(info.config)) continue;
    const source = await upstreamSkills(info, SKILLS_EXTENSION_ID);
    if (source) members.push({ name: info.name, source });
    else if (info.status !== 'connected') offline.push(info.name);
  }
  const { skills, failed } = await groupUpstreamSkills(members).sources();
  return {
    skills: skills.map(({ entry, server, repeatedBy }) => {
      const published =
        entry.resources === 'dynamic'
          ? undefined
          : entry.resources.map(({ uri, size }) => ({
              path: uri.slice(root(entry.uri).length),
              size,
            }));
      return {
        uri: entry.uri,
        name: entry.frontmatter.name,
        description: entry.frontmatter.description,
        server,
        ...(repeatedBy.length ? { alsoProvidedBy: repeatedBy } : {}),
        ...(published ? { files: published } : {}),
      };
    }),
    unavailableServers: [...offline, ...failed].sort(),
  };
};

const preview = (content: { text?: string; blob?: string; mimeType?: string }): SkillPreview => {
  const bytes =
    content.text === undefined
      ? Buffer.from(content.blob ?? '', 'base64').length
      : Buffer.byteLength(content.text);
  if (bytes > MAX_SKILL_PREVIEW_BYTES) return { kind: 'too-large' };
  if (content.text !== undefined) return { kind: 'text', text: content.text };
  if (content.mimeType === 'image/png' || content.mimeType === 'image/jpeg')
    return { kind: 'image', mimeType: content.mimeType, base64: content.blob! };
  return { kind: 'binary' };
};

/**
 * Read one file of a Skill served by `info`, through the same access, proxy, resource, content
 * policy and integrity checks its route uses. The URI is rebuilt from that server's own Skill, so
 * two servers publishing the same Skill URI can never answer for each other.
 */
export const previewUpstreamSkillFile = async (
  info: ServerInfo,
  skillUri: string,
  path: string,
): Promise<SkillPreview> => {
  validateSkillPath(path);
  const source = await upstreamSkills(info, SKILLS_EXTENSION_ID);
  if (!source) throw unavailable();
  const result = await source.read(root(skillUri) + path);
  const content = result?.contents[0];
  if (!content) throw unavailable();
  return preview(content);
};
