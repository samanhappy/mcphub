/**
 * Pre-save GraphQL tool statistics for the import preview (#1657).
 *
 * A GraphQL source is fully determined by its configuration, so the preview
 * measures exactly what a real connection would expose: it builds the same
 * throwaway client, which validates the schema and every operation and rejects
 * mutations and subscriptions. Nothing is persisted and the GraphQL endpoint
 * itself is only SSRF-checked; the one request a preview can make is an OAuth2
 * client-credentials exchange when the configuration declares one.
 *
 * Token estimation reuses the Context Footprint estimator so preview numbers
 * agree with the per-server footprint shown elsewhere in the dashboard.
 */
import { GraphQLClient } from '../clients/graphql.js';
import type { ServerConfig, GraphQLToolStats } from '../types/index.js';
import { itemCostForTool } from '../utils/tokenCost.js';

export async function previewGraphQLToolStats(
  config: ServerConfig,
): Promise<GraphQLToolStats> {
  // persistOAuth2Token is left unset so any token refresh result stays in
  // memory only; the preview never writes to the DAO.
  const client = new GraphQLClient(config);
  await client.initialize();

  const tools = client.getTools().map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));

  const items = await Promise.all(tools.map((tool) => itemCostForTool(tool)));

  return {
    toolCount: tools.length,
    definitionsBytes: Buffer.byteLength(JSON.stringify(tools)),
    estimatedTokens: items.reduce((sum, item) => sum + item.cost, 0),
    warnings: client.getWarnings(),
  };
}
