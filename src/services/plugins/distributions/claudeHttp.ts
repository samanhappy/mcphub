import type { IGroup } from '../../../types/index.js';
import { buildPluginArchive } from '../archive.js';
import { buildClaudePlugin } from '../formats/claude.js';
import { buildPluginSnapshots } from '../snapshot.js';

// Claude Code limits the total uncompressed content to 50 times the ZIP size.
const maxCompressionRatio = 50;
const marketplacePath = '/plugins/claude';
export const marketplaceRoutes = (prefix: string) => [
  prefix + marketplacePath + '/marketplace.json',
  prefix + marketplacePath + '/:id/:digest.zip',
];

export { marketplaceBase } from '../../../utils/marketplaceBase.js';

// Build the index and the download from the same inputs. Never persist a caller's archive.
export function buildMarketplace(
  groups: IGroup[],
  base: string,
  header: string | undefined,
  download?: string,
) {
  const plugins = [];
  for (const snapshot of buildPluginSnapshots(groups, base)) {
    const { metadata, files } = buildClaudePlugin(snapshot, header);
    const { zip, sha256 } = buildPluginArchive(files, maxCompressionRatio);
    if (download) return download === sha256 ? zip : undefined;
    plugins.push({
      ...metadata,
      source: {
        source: 'archive',
        url: base + marketplacePath + '/' + snapshot.groupId + '/' + sha256 + '.zip',
        sha256,
      },
    });
  }
  if (download) return undefined;
  return {
    name: 'mcphub',
    owner: { name: 'MCPHub' },
    metadata: { description: 'MCPHub groups and published Skills' },
    plugins,
  };
}
