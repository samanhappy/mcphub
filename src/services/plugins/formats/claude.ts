import { createHash } from 'node:crypto';
import type { PluginSnapshot } from '../snapshot.js';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const json = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');

export function buildClaudePlugin(snapshot: PluginSnapshot, header: string) {
  const { name, description, mcpEndpoint, skills } = snapshot;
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
  const sorted = [...files.keys()].sort();
  const digest = sha(
    json([name, description, sorted.map((path) => [path, sha(files.get(path)!)])]),
  );
  const version = '1.0.0-snapshot.h' + digest.slice(0, 24);
  const metadata = { name, version, description, author: { name: 'MCPHub' } };
  files.set('.claude-plugin/plugin.json', json(metadata));
  return { metadata, files };
}
