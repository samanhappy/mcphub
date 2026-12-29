import { logger } from '../utils/logger.js';
import { summarizeErrorForLogging } from '../utils/serialization.js';
import {
  skillCovers,
  unavailable,
  type UpstreamSkill,
  type UpstreamSkills,
} from './upstreamSkills.js';

// One unresponsive member must not hold up the rest of the group for the full
// upstream request timeout.
const MEMBER_TIMEOUT_MS = 10_000;

export interface GroupSkillMember {
  name: string;
  source: UpstreamSkills;
}

/** Which members may answer an ordinary resource read, and which one goes first. */
export interface OrdinaryReadScope {
  excluded: ReadonlySet<string>;
  preferred?: string;
}

type MemberSkill = GroupSkillMember & { entry: UpstreamSkill };

// A dynamic manifest does not name its supporting files, so a repeated dynamic
// Skill accounts for everything below its root.
const copyCovers = (entry: UpstreamSkill, target: string) =>
  skillCovers(entry, target) ||
  (entry.resources === 'dynamic' && target.startsWith(entry.uri.slice(0, -'SKILL.md'.length)));

/**
 * The Skills of a group's member servers as one catalog. URIs are passed through
 * unchanged, so when members publish the same Skill URI only the first member in
 * group order serves it. Like its members, this lives for a single request.
 */
export function groupUpstreamSkills(members: GroupSkillMember[]) {
  const catalog = async () => {
    const results = await Promise.allSettled(
      members.map(({ source }) => source.catalog(AbortSignal.timeout(MEMBER_TIMEOUT_MS))),
    );
    const merged = new Map<string, MemberSkill>();
    const repeated: MemberSkill[] = [];
    const failed: string[] = [];
    results.forEach((result, index) => {
      const { name, source } = members[index];
      if (result.status === 'rejected') {
        logger.warn(
          `[skills] Skipping Skills of server '${name}':`,
          summarizeErrorForLogging(result.reason),
        );
        failed.push(name);
        return;
      }
      for (const entry of result.value) {
        const served = merged.get(entry.uri);
        if (!served) {
          merged.set(entry.uri, { name, source, entry });
        } else if (served.name !== name) {
          logger.debug(`[skills] '${name}' repeats ${entry.uri} of an earlier group member`);
          repeated.push({ name, source, entry });
        }
      }
    });
    return { merged, repeated, failed };
  };
  // Resolve files through the merged catalog, so a repeated Skill never mixes
  // files from two servers.
  const locate = async (target: string, isDirectory = false) => {
    const { merged, repeated } = await catalog();
    const served = Array.from(merged.values());
    const owner = served.find(({ entry }) => skillCovers(entry, target, isDirectory));
    return { owner, served, repeated };
  };
  return {
    list: async () => Array.from((await catalog()).merged.values(), ({ entry }) => entry),
    /** The listed Skills with the servers that publish them, and the servers that failed. */
    async sources() {
      const { merged, repeated, failed } = await catalog();
      const skills = Array.from(merged.values(), ({ entry, name }) => ({
        entry,
        server: name,
        repeatedBy: repeated.filter((copy) => copy.entry.uri === entry.uri).map((copy) => copy.name),
      }));
      return { skills, failed };
    },
    async get(target: string) {
      const owner = (await catalog()).merged.get(target);
      if (owner) return owner.source.get(target);
      // Servers may serve Skills that they do not list.
      const results = await Promise.allSettled(
        members.map(({ source }) => source.get(target, AbortSignal.timeout(MEMBER_TIMEOUT_MS))),
      );
      for (const result of results) if (result.status === 'fulfilled') return result.value;
      throw unavailable();
    },
    directoryRead: members.some(({ source }) => source.directoryRead),
    async readDirectory(target: string, cursor?: string) {
      const { owner } = await locate(target, true);
      if (!owner?.source.directoryRead) throw unavailable();
      return owner.source.readDirectory(target, cursor, owner.entry);
    },
    /**
     * Calls `readOrdinary` when no served manifest covers the URI. The members it
     * receives publish the URI in a copy of a Skill that another member serves, so
     * they must not answer that read. The member that serves a dynamic Skill goes first
     * for the files below its root: a deselected copy may list the same files.
     */
    async read<T>(target: string, readOrdinary: (scope: OrdinaryReadScope) => Promise<T>) {
      const { owner, served, repeated } = await locate(target);
      if (owner) return owner.source.read(target, owner.entry);
      const copies = repeated.filter(({ entry }) => copyCovers(entry, target));
      return readOrdinary({
        excluded: new Set(copies.map(({ name }) => name)),
        preferred: served.find(({ entry }) => copyCovers(entry, target))?.name,
      });
    },
  };
}
export type GroupUpstreamSkills = ReturnType<typeof groupUpstreamSkills>;
