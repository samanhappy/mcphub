import { createHash } from 'node:crypto';
import { buildPluginArchive } from '../../src/services/plugins/archive.js';
import { buildClaudePlugin } from '../../src/services/plugins/formats/claude.js';
import { buildPluginSnapshots, MarketplaceLimit } from '../../src/services/plugins/snapshot.js';
import type { IGroup } from '../../src/types/index.js';

const group: IGroup = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Team A',
  servers: ['private-upstream'],
  skillsDelivery: 'off',
};
const base = 'https://hub.example/hub';

it('projects only distributable group data and applies the catalog limit before yielding', () => {
  const [snapshot] = buildPluginSnapshots([group], base);
  expect(snapshot).toEqual({
    groupId: group.id,
    name: 'team-a',
    description: 'MCPHub group Team A',
    mcpEndpoint: base + '/mcp/' + group.id,
    skills: new Map(),
  });
  const oversized = buildPluginSnapshots(Array(257).fill(group), base);
  expect(() => oversized.next()).toThrow(MarketplaceLimit);
});

it('uses readable names and omits ambiguous or invalid plugins without affecting other groups', () => {
  const groups = [
    group,
    { ...group, name: 'TEAM--A' },
    { ...group, name: '研发' },
    { ...group, name: 'Dév Tools!' },
    { ...group, name: '研发', pluginName: 'team' },
    { ...group, pluginName: '../bad' },
  ];
  const snapshots = [...buildPluginSnapshots(groups, base)];
  expect(snapshots.map(({ name }) => name)).toEqual(['dev-tools', 'team']);
  expect(snapshots[0].mcpEndpoint).toBe(base + '/mcp/' + group.id);
});

it('preserves the original Claude version and keeps format files out of shared snapshots', () => {
  const [snapshot] = buildPluginSnapshots([group], base);
  const skills = new Map([
    ['skills/greet/SKILL.md', Buffer.from('---\nname: greet\ndescription: Test\n---\nHello')],
    ['skills/greet/assets/data.bin', Buffer.from([0, 255])],
  ]);
  const input = { ...snapshot, name: 'group-' + group.id, skills };
  const { metadata, files } = buildClaudePlugin(input, 'X-Token');
  expect(metadata.version).toBe('1.0.0-snapshot.h2515d81801b1a893bbaf7953');
  expect(files.size).toBe(4);
  expect(skills.size).toBe(2);
  expect(buildClaudePlugin(input, 'Authorization').metadata.version).not.toBe(metadata.version);
  skills.set('skills/greet/SKILL.md', Buffer.from('updated'));
  expect(buildClaudePlugin(input, 'X-Token').metadata.version).not.toBe(metadata.version);
});

it('archives arbitrary plugin files deterministically regardless of insertion order', () => {
  const files = new Map([
    ['plugin.json', Buffer.from('{}')],
    ['assets/data.bin', Buffer.from([0, 255])],
  ]);
  const archive = buildPluginArchive(files);
  expect(buildPluginArchive(new Map([...files].reverse()))).toEqual(archive);
  expect(archive.sha256).toBe(createHash('sha256').update(archive.zip).digest('hex'));
});
