import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';
import type { IGroup } from '../types/index.js';
import {
  listSkillSnapshots,
  readPublishedSkillFiles,
  validateSkillPath,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILES,
} from './hostedSkillCatalog.js';

const marketplacePath = '/plugins/claude';
export const marketplaceRoutes = (prefix: string) => [
  prefix + marketplacePath + '/marketplace.json',
  prefix + marketplacePath + '/:id/:digest.zip',
];
export class MarketplaceLimit extends Error {}

export function marketplaceBase(raw?: string) {
  if (!raw || /[?#$]/.test(raw) || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    /^(?:127\.|169\.254\.|localhost\.?$|\[::1\]$|\[fe[89ab]|metadata\.google\.internal\.?$)/i.test(
      url.hostname,
    )
  )
    return;
  return url.href.replace(/\/+$/, '');
}

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const json = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');

// Build the index and the download from the same inputs. Never persist a caller's archive.
export function buildMarketplace(
  groups: IGroup[],
  base: string,
  header: string,
  download?: string,
) {
  if (groups.length > 256) throw new MarketplaceLimit();
  const snapshots = groups.some((group) => group.skillsDelivery !== 'off')
    ? listSkillSnapshots((snapshot) => snapshot).filter(({ skill }) => skill.enabled)
    : [];
  let remainingBytes = 2 * MAX_SKILL_BYTES;
  let remainingFiles = 4096;
  const plugins = [];
  for (const group of groups) {
    const name = 'group-' + group.id;
    const description = 'MCPHub group ' + group.name;
    const files = new Map<string, Buffer>();
    files.set(
      '.mcp.json',
      json({
        mcpServers: {
          [name]: {
            type: 'http',
            url: base + '/mcp/' + group.id,
            headers: { [header]: 'Bearer ${MCPHUB_TOKEN}' },
          },
        },
      }),
    );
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
          files.set('skills/' + skill.name + '/' + file.path, file.bytes);
      }
    }
    const sorted = [...files.keys()].sort();
    const digest = sha(
      json([name, description, sorted.map((path) => [path, sha(files.get(path)!)])]),
    );
    const version = '1.0.0-snapshot.h' + digest.slice(0, 24);
    const metadata = { name, version, description, author: { name: 'MCPHub' } };
    files.set('.claude-plugin/plugin.json', json(metadata));
    const archive = new AdmZip();
    for (const path of [...files.keys()].sort()) {
      const entry = archive.addFile(path, files.get(path)!, '', 0o100644);
      entry.header.time = new Date(2000, 0, 1);
    }
    const zip = archive.toBuffer();
    const sha256 = sha(zip);
    if (download) return download === sha256 ? zip : undefined;
    plugins.push({
      ...metadata,
      source: {
        source: 'archive',
        url: base + marketplacePath + '/' + group.id + '/' + sha256 + '.zip',
        sha256,
      },
    });
  }
  return {
    name: 'mcphub',
    owner: { name: 'MCPHub' },
    metadata: { description: 'MCPHub groups and published Skills' },
    plugins,
  };
}
