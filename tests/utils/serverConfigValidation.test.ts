import {
  isPrivilegedServerConfig,
  isStdioServerConfig,
  getPrivilegedServerConfigError,
} from '../../src/utils/serverConfigValidation.js';
import { ServerConfig } from '../../src/types/index.js';

const config = (partial: Partial<ServerConfig>): ServerConfig => partial as ServerConfig;

describe('isPrivilegedServerConfig', () => {
  it.each([
    { url: 'https://example.com/mcp', oauth: { authorizationRelay: { allowedRedirectOrigins: ['https://login.example.com'] } } },
    { url: 'https://example.com/mcp', passthroughHeaders: ['X-Tenant'] },
    { openapi: { url: 'https://example.com/schema', passthroughHeaders: ['X-Tenant'] } },
  ])('flags admin-controlled configuration as privileged: %p', (value) => {
    expect(isPrivilegedServerConfig(config(value))).toBe(true);
  });

  it('flags explicit stdio type', () => {
    expect(isPrivilegedServerConfig(config({ type: 'stdio', url: 'http://x' }))).toBe(true);
  });

  it('flags command-carrying configs even without a stdio type', () => {
    expect(isPrivilegedServerConfig(config({ command: 'npx' }))).toBe(true);
    expect(isPrivilegedServerConfig(config({ args: ['-y', 'mcp-server'] }))).toBe(true);
  });

  it('flags configs without any remote target (implicit stdio shape)', () => {
    expect(isPrivilegedServerConfig(config({}))).toBe(true);
  });

  it('allows url-based servers without command or stdio type', () => {
    expect(isPrivilegedServerConfig(config({ url: 'http://example.com/sse' }))).toBe(false);
    expect(isPrivilegedServerConfig(config({ type: 'sse', url: 'http://x' }))).toBe(false);
    expect(isPrivilegedServerConfig(config({ type: 'streamable-http', url: 'http://x' }))).toBe(
      false,
    );
  });

  it('allows OpenAPI servers backed by url or inline schema', () => {
    expect(isPrivilegedServerConfig(config({ openapi: { url: 'https://x/openapi.json' } }))).toBe(
      false,
    );
    expect(isPrivilegedServerConfig(config({ openapi: { schema: { openapi: '3.1.0' } } }))).toBe(
      false,
    );
  });

  it('allows a GraphQL server with inline documents', () => {
    expect(
      isPrivilegedServerConfig(
        config({
          type: 'graphql',
          url: 'https://x/graphql',
          graphql: { schema: 'type Query { ok: Boolean }', operations: [{ document: 'query A { ok }' }] },
        }),
      ),
    ).toBe(false);
  });
});

describe('per-user allowStdioInstall permission checks', () => {
  const trustedMember = { isAdmin: false, allowStdioInstall: true };
  const regularMember = { isAdmin: false, allowStdioInstall: false };

  it('allows stdio and private staging configs for users with allowStdioInstall', () => {
    expect(isStdioServerConfig(config({ type: 'stdio', command: 'npx', args: ['-y', 'demo'] }))).toBe(
      true,
    );
    expect(
      getPrivilegedServerConfigError(
        config({ type: 'stdio', command: 'npx', args: ['-y', 'demo'] }),
        trustedMember,
      ),
    ).toBeNull();
    expect(
      getPrivilegedServerConfigError(
        config({
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@fangjunjie/ssh-mcp-server@1.11.0'],
          staging: { adapter: 'ssh' },
        }),
        trustedMember,
      ),
    ).toBeNull();
    expect(
      getPrivilegedServerConfigError(
        config({ type: 'stdio', command: 'npx', args: ['-y', 'demo'] }),
        regularMember,
      ),
    ).toBe('Only admins can create or modify stdio-based servers');
  });

  it.each([
    {
      type: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'demo'],
      staging: { adapter: 'ssh' as const, shared: true },
    },
    {
      type: 'streamable-http' as const,
      url: 'https://example.com/mcp',
      passthroughHeaders: ['X-Tenant'],
    },
    {
      type: 'openapi' as const,
      openapi: { url: 'https://example.com/openapi.json', passthroughHeaders: ['X-Tenant'] },
    },
    {
      type: 'graphql' as const,
      url: 'https://example.com/graphql',
      graphql: {
        schema: 'type Query { ok: Boolean }',
        operations: [{ document: 'query A { ok }' }],
        passthroughHeaders: ['X-Tenant'],
      },
    },
    {
      type: 'graphql' as const,
      url: 'https://example.com/graphql',
      graphql: { schemaPath: 'schema.graphql', root: '/srv/graphql' },
    },
    {
      type: 'graphql' as const,
      url: 'https://example.com/graphql',
      graphql: {
        schema: 'type Query { ok: Boolean }',
        operations: [{ path: 'ops/find.graphql' }],
      },
    },
    {
      type: 'streamable-http' as const,
      url: 'https://example.com/mcp',
      oauth: { allowInsecureTokenEndpoint: true },
    },
    {
      type: 'streamable-http' as const,
      url: 'https://example.com/mcp',
      oauth: { authorizationRelay: { allowedRedirectOrigins: ['https://login.example.com'] } },
    },
  ])('keeps admin-only options blocked even when allowStdioInstall is true: %p', (value) => {
    expect(getPrivilegedServerConfigError(config(value), trustedMember)).toBeTruthy();
    expect(getPrivilegedServerConfigError(config(value), { isAdmin: true })).toBeNull();
  });
});
