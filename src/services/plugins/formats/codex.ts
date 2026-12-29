import type { PluginSnapshot } from '../snapshot.js';
import { json, pluginMetadata } from './metadata.js';

export function buildCodexPlugin(snapshot: PluginSnapshot, header: string | undefined) {
  const { name, mcpEndpoint, skills } = snapshot;
  const files = new Map(skills);
  // Codex's portable mcp.json reader drops bearer credentials. Use its native config.
  const auth = !header
    ? {}
    : header.toLowerCase() === 'authorization'
      ? { bearer_token_env_var: 'MCPHUB_TOKEN' }
      : { env_http_headers: { [header]: 'MCPHUB_AUTH_HEADER' } };
  files.set(
    '.mcp.json',
    json({ mcpServers: { [name]: { type: 'http', url: mcpEndpoint, ...auth } } }),
  );
  const metadata = pluginMetadata(snapshot, files);
  files.set('.codex-plugin/plugin.json', json({ ...metadata, mcpServers: './.mcp.json' }));
  return { metadata, files };
}
