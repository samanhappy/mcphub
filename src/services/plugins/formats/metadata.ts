import { createHash } from 'node:crypto';
import type { PluginSnapshot } from '../snapshot.js';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const json = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');

export function pluginMetadata(
  { name, description }: PluginSnapshot,
  files: ReadonlyMap<string, Buffer>,
) {
  const sorted = [...files.keys()].sort();
  const digest = sha(
    json([name, description, sorted.map((path) => [path, sha(files.get(path)!)])]),
  );
  const version = '1.0.0-snapshot.h' + digest.slice(0, 24);
  return { name, version, description, author: { name: 'MCPHub' } };
}
