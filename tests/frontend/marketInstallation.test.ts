import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getMarketInstallConfig } from '../../frontend/src/utils/marketInstallation.js';
import type { MarketServer, MarketServerInstallation } from '../../frontend/src/types';

const serversDir = path.resolve(process.cwd(), 'servers');
const catalog: Record<string, MarketServer> = Object.fromEntries(
  readdirSync(serversDir)
    .filter((file) => file.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b))
    .map((file) => [
      file.slice(0, -'.json'.length),
      JSON.parse(readFileSync(path.join(serversDir, file), 'utf8')) as MarketServer,
    ]),
);

test.each(Object.entries(catalog))(
  '%s has usable installation defaults',
  (_, { installations }) => {
    expect(getMarketInstallConfig(installations)).toBeDefined();
    for (const [key, method] of Object.entries(installations)) {
      const config = getMarketInstallConfig({ [key]: method });

      if (method.type === 'http') {
        expect(method.url).toMatch(/^https?:\/\//);
        expect(new URL(method.url).hostname).toBeTruthy();
        expect(config).toEqual({
          type: 'streamable-http',
          url: method.url,
          headers: method.headers,
        });
      } else {
        expect(['stdio', 'npm', 'uvx', 'docker', 'cli', 'python', 'custom']).toContain(method.type);
        expect(method.command).toMatch(/\S/);
        expect(method.args).toEqual(expect.any(Array));
        for (const arg of method.args) expect(typeof arg).toBe('string');
        expect(config).toEqual({
          type: 'stdio',
          command: method.command,
          args: method.args,
          env: method.env,
        });
      }
    }
  },
);

test('stripe connects to the hosted MCP endpoint instead of the deprecated npm proxy', () => {
  const stripe = catalog.stripe;
  const config = getMarketInstallConfig(stripe.installations);

  expect(config).toMatchObject({
    type: 'streamable-http',
    url: 'https://mcp.stripe.com',
  });
  expect(Object.values(stripe.installations).every((method) => method.type === 'http')).toBe(true);
});

test('prefers npm, uvx and default over the first listed method', () => {
  const remote = { type: 'http', url: 'https://example.com/mcp' } as const;
  const local: MarketServerInstallation = { type: 'stdio', command: 'npx', args: ['example'] };
  for (const key of ['npm', 'uvx', 'default']) {
    expect(getMarketInstallConfig({ remote, [key]: local })).toEqual(local);
  }
  expect(getMarketInstallConfig({})).toBeUndefined();
});
