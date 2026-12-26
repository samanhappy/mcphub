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
    const merged = new Map<string, { entry: UpstreamSkill; source: UpstreamSkills }>();
    results.forEach((result, index) => {
      const { name, source } = members[index];
      if (result.status === 'rejected') {
        logger.warn(
          `[skills] Skipping Skills of server '${name}':`,
          summarizeErrorForLogging(result.reason),
        );
        return;
      }
      for (const entry of result.value) {
        if (merged.has(entry.uri)) {
          logger.debug(`[skills] '${name}' repeats ${entry.uri} of an earlier group member`);
        } else {
          merged.set(entry.uri, { entry, source });
        }
      }
    });
    return merged;
  };
  // Resolve files through the merged catalog, so a repeated Skill never mixes
  // files from two servers.
  const locate = async (target: string, isDirectory = false) => {
    for (const owner of (await catalog()).values()) {
      if (skillCovers(owner.entry, target, isDirectory)) return owner;
    }
  };
  return {
    list: async () => Array.from((await catalog()).values(), ({ entry }) => entry),
    async get(target: string) {
      const owner = (await catalog()).get(target);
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
      const owner = await locate(target, true);
      if (!owner?.source.directoryRead) throw unavailable();
      return owner.source.readDirectory(target, cursor, owner.entry);
    },
    /** Undefined when no published manifest covers the URI. */
    async read(target: string) {
      const owner = await locate(target);
      return owner?.source.read(target, owner.entry);
    },
  };
}
export type GroupUpstreamSkills = ReturnType<typeof groupUpstreamSkills>;
