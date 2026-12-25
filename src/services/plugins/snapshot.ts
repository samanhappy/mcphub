import { conflictingPluginNames, marketplacePluginName } from '../../utils/marketplaceBase.js';
import type { IGroup } from '../../types/index.js';
import {
  listSkillSnapshots,
  readPublishedSkillFiles,
  validateSkillPath,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILES,
} from '../hostedSkillCatalog.js';

export class MarketplaceLimit extends Error {}

export interface PluginSnapshot {
  groupId: string;
  name: string;
  description: string;
  mcpEndpoint: string;
  skills: ReadonlyMap<string, Buffer>;
}

// Iterate authorized groups one at a time while sharing the catalog's resource limits.
export function* buildPluginSnapshots(
  groups: readonly IGroup[],
  base: string,
): Generator<PluginSnapshot> {
  if (groups.length > 256) throw new MarketplaceLimit();
  const snapshots = groups.some((group) => group.skillsDelivery !== 'off')
    ? listSkillSnapshots((snapshot) => snapshot).filter(({ skill }) => skill.enabled)
    : [];
  let remainingBytes = 2 * MAX_SKILL_BYTES;
  let remainingFiles = 4096;
  const conflicts = conflictingPluginNames(groups);
  for (const group of groups) {
    const name = marketplacePluginName(group);
    if (!name || conflicts.has(name)) continue;
    const description = 'MCPHub group ' + group.name;
    const skills = new Map<string, Buffer>();
    const paths = new Set<string>();
    const directories = new Set<string>();
    let bytes = 0;
    if (group.skillsDelivery !== 'off') {
      for (const snapshot of snapshots) {
        const { skill } = snapshot;
        if (!skill.groupIds.includes(group.id)) continue;
        for (const file of skill.files) {
          const path = 'skills/' + skill.name + '/' + file.path;
          validateSkillPath(path);
          const key = path.normalize('NFC').toUpperCase();
          if (paths.has(key) || directories.has(key)) throw new Error('Conflicting Skill paths');
          for (let i = key.indexOf('/'); i >= 0; i = key.indexOf('/', i + 1)) {
            const dir = key.slice(0, i);
            if (paths.has(dir)) throw new Error('Conflicting Skill paths');
            directories.add(dir);
          }
          paths.add(key);
          bytes += file.size;
          remainingBytes -= file.size;
          if (
            bytes > MAX_SKILL_BYTES ||
            paths.size > MAX_SKILL_FILES ||
            remainingBytes < 0 ||
            --remainingFiles < 0
          )
            throw new MarketplaceLimit();
        }
        const verified = readPublishedSkillFiles(snapshot);
        if (!verified) throw new Error('Skill snapshot changed');
        for (const file of verified)
          skills.set('skills/' + skill.name + '/' + file.path, file.bytes);
      }
    }
    yield { groupId: group.id, name, description, mcpEndpoint: base + '/mcp/' + group.id, skills };
  }
}
