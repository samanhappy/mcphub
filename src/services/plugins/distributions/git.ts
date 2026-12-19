import type { PluginSnapshot } from '../snapshot.js';
import { buildClaudePlugin } from '../formats/claude.js';
import { buildCodexPlugin } from '../formats/codex.js';
import { json } from '../formats/metadata.js';

export class InvalidGitPath extends Error {}

export function buildGitMarketplace(snapshot: PluginSnapshot, header: string) {
  // A Skill attachment must never supply Git metadata or change checkout behavior.
  for (const path of snapshot.skills.keys()) {
    if (
      path
        .split('/')
        .some((part) =>
          /^(?:\.git(?:attributes|ignore|modules)?|git~1)$/i.test(
            part.normalize('NFKC').replace(/\p{Cf}/gu, ''),
          ),
        )
    )
      throw new InvalidGitPath();
  }
  const files = new Map<string, Buffer>();
  const { name, groupId } = snapshot;
  const catalog = 'mcphub-' + groupId;
  const claude = buildClaudePlugin(snapshot, header);
  const codex = buildCodexPlugin(snapshot, header);
  for (const [client, plugin] of [
    ['claude', claude],
    ['codex', codex],
  ] as const) {
    for (const [path, bytes] of plugin.files) files.set(`plugins/${client}/${name}/${path}`, bytes);
  }
  files.set(
    '.claude-plugin/marketplace.json',
    json({
      name: catalog,
      owner: { name: 'MCPHub' },
      plugins: [{ ...claude.metadata, source: './plugins/claude/' + name }],
    }),
  );
  files.set(
    '.agents/plugins/marketplace.json',
    json({
      name: catalog,
      plugins: [
        {
          name,
          source: { source: 'local', path: './plugins/codex/' + name },
          category: 'Productivity',
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        },
      ],
    }),
  );
  files.set(
    'README.md',
    Buffer.from(`# ${catalog}

Keep this repository private. All readers can access published Skills and Git history.
Set MCPHUB_TOKEN to your own group key outside Git before starting Claude Code or Codex.
${header.toLowerCase() === 'authorization' ? '' : 'For Codex with a custom header, set MCPHUB_AUTH_HEADER to the full Bearer value instead.\n'}
Add this repository as a marketplace and install ${name}@${catalog}.
After the administrator publishes a new version, refresh the marketplace and update the plugin in your client.
`),
  );
  return files;
}
