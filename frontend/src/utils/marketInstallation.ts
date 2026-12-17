import type { MarketServer, ServerConfig } from '../types/index.js';

export function getMarketInstallConfig(
  methods: MarketServer['installations'],
): ServerConfig | undefined {
  if (!methods) return undefined;
  const method = methods.npm ?? methods.uvx ?? methods.default ?? Object.values(methods)[0];
  if (!method) return undefined;

  if (method.type === 'http') {
    return { type: 'streamable-http', url: method.url, headers: method.headers };
  }

  return { type: 'stdio', command: method.command, args: method.args, env: method.env };
}
