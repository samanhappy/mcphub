import type { PluginSnapshot } from '../snapshot.js';
import { json, pluginMetadata } from './metadata.js';

export function buildClaudePlugin(snapshot: PluginSnapshot, header: string) {
  const { name, mcpEndpoint, skills } = snapshot;
  const files = new Map(skills);
  files.set(
    '.mcp.json',
    json({
      mcpServers: {
        [name]: {
          type: 'http',
          url: mcpEndpoint,
          headers: { [header]: 'Bearer ${MCPHUB_TOKEN}' },
        },
      },
    }),
  );
  const metadata = pluginMetadata(snapshot, files);
  files.set('.claude-plugin/plugin.json', json(metadata));
  return { metadata, files };
}
