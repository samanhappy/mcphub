import { normalizeServerConfigForPersistence } from '../../src/utils/serverConfigPersistence.js';
import { ServerConfig, ServerInfo } from '../../src/types/index.js';
import { hasConnectionRelevantChange } from '../../src/utils/connectionRelevantConfig.js';
import {
  applyStoredMetadataDocumentMarker,
  normalizeToolConfig,
  readStoredServerTags,
  readStoredToolTags,
  readStoredToolsTags,
  readStoredMetadataUrl,
} from '../../src/utils/serverConfigPersistence.js';
import { logger } from '../../src/utils/logger.js';

describe('normalizeServerConfigForPersistence', () => {
  it.each([undefined, false, true])(
    'preserves proxySkills=%s only for Streamable HTTP',
    (proxySkills) => {
      const config = { url: 'https://example.com/mcp', proxySkills };
      expect(
        normalizeServerConfigForPersistence({ ...config, type: 'streamable-http' }).proxySkills,
      ).toBe(proxySkills);
      expect(
        normalizeServerConfigForPersistence({ ...config, type: 'sse' }).proxySkills,
      ).toBeUndefined();
    },
  );

  it('preserves opt-in authorization parameters', () => {
    const authorizationParams = { access_type: 'offline', prompt: 'consent' };
    expect(
      normalizeServerConfigForPersistence({
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        oauth: { authorizationParams },
      }).oauth?.authorizationParams,
    ).toEqual(authorizationParams);
  });

  it.each([
    'state',
    'STATE',
    'resource',
    'request_uri',
    'response_mode',
    'dpop_jkt',
    'id_token_hint',
    'client_secret',
  ])('rejects unsupported authorization parameter %s', (key) => {
    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        oauth: { authorizationParams: { [key]: 'test' } },
      }),
    ).toThrow(/oauth.authorizationParams/);
  });

  it('preserves absolute OAuth expiry alongside its shared access token', () => {
    const config = {
      type: 'streamable-http' as const,
      url: 'https://example.com/mcp',
      oauth: { accessToken: 'opaque', accessTokenExpiresAt: 12345 },
    };
    expect(normalizeServerConfigForPersistence(config).oauth?.accessTokenExpiresAt).toBe(12345);
  });

  it('keeps remote keep-alive checks disabled by default', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
    });

    expect(normalized).toMatchObject({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      enableKeepAlive: false,
    });
    expect(normalized).toHaveProperty('keepAliveInterval', undefined);
  });

  it('preserves explicitly enabled remote keep-alive checks', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      enableKeepAlive: true,
    });

    expect(normalized).toMatchObject({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      enableKeepAlive: true,
      keepAliveInterval: 60000,
    });
  });

  it('falls back to the default keep-alive interval when the stored value is not positive', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'sse',
      url: 'https://example.com/sse',
      enableKeepAlive: true,
      keepAliveInterval: -1,
    });

    expect(normalized).toMatchObject({
      type: 'sse',
      url: 'https://example.com/sse',
      enableKeepAlive: true,
      keepAliveInterval: 60000,
    });
  });

  it('clears empty remote collections while preserving explicit field presence for DB/JSON persistence', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'sse',
      description: '',
      url: ' https://example.com/sse ',
      env: {},
      headers: {},
      passthroughHeaders: [],
      oauth: {},
      options: {},
      enableKeepAlive: false,
      keepAliveInterval: 60000,
    });

    expect(normalized).toMatchObject({
      type: 'sse',
      url: 'https://example.com/sse',
      enableKeepAlive: false,
    });
    expect(normalized).toHaveProperty('description', undefined);
    expect(normalized).toHaveProperty('env', undefined);
    expect(normalized).toHaveProperty('headers', undefined);
    expect(normalized).toHaveProperty('passthroughHeaders', undefined);
    expect(normalized).toHaveProperty('oauth', undefined);
    expect(normalized).toHaveProperty('options', undefined);
    expect(normalized).toHaveProperty('keepAliveInterval', undefined);
  });

  it('clears stale remote fields when switching to stdio', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'stdio',
      description: ' local ',
      url: 'https://example.com/sse',
      command: ' npx ',
      args: ['-y', 'demo-server'],
      env: {},
      headers: {
        Authorization: 'Bearer token',
      },
      passthroughHeaders: ['Authorization'],
      oauth: {
        clientId: 'client-id',
      },
      openapi: {
        version: '3.1.0',
        url: 'https://example.com/openapi.json',
      },
      enableKeepAlive: true,
      keepAliveInterval: 15000,
    });

    expect(normalized).toMatchObject({
      type: 'stdio',
      description: 'local',
      command: 'npx',
      args: ['-y', 'demo-server'],
    });
    expect(normalized).toHaveProperty('url', undefined);
    expect(normalized).toHaveProperty('headers', undefined);
    expect(normalized).toHaveProperty('passthroughHeaders', undefined);
    expect(normalized).toHaveProperty('oauth', undefined);
    expect(normalized).toHaveProperty('openapi', undefined);
    expect(normalized).toHaveProperty('enableKeepAlive', undefined);
    expect(normalized).toHaveProperty('keepAliveInterval', undefined);
  });

  it('strips runtime-only npx/uvx package fields so they never persist (#1166)', () => {
    // These runtime-only fields (packageVersion/latestVersion/updateAvailable) are
    // added by #1186 as top-level ServerInfo fields surfaced on the API response.
    // The config is typed as ServerConfig & those ServerInfo fields to honestly
    // express a client round-tripping the fetched config verbatim back into a save.
    const input: ServerConfig &
      Pick<ServerInfo, 'packageVersion' | 'latestVersion' | 'updateAvailable'> = {
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'cowsay'],
      packageVersion: '1.6.0',
      latestVersion: '2.0.0',
      updateAvailable: true,
    };
    const normalized = normalizeServerConfigForPersistence(input);

    expect(normalized).toMatchObject({ type: 'stdio', command: 'npx', args: ['-y', 'cowsay'] });
    expect(normalized).not.toHaveProperty('packageVersion');
    expect(normalized).not.toHaveProperty('latestVersion');
    expect(normalized).not.toHaveProperty('updateAvailable');
  });

  it('preserves an explicitly enabled per-session client', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'demo-server'],
      perSessionClient: true,
    });

    expect(normalized).toHaveProperty('perSessionClient', true);
  });

  it('keeps per-session client present (not merely absent) so unchecking it clears the stored value', () => {
    // The dashboard drops the key from the JSON payload when unchecked, so the
    // incoming config has no `perSessionClient`. Normalization must still emit an
    // explicit key — otherwise the DAO update treats it as "unchanged" and a
    // previously-enabled server can never be turned off.
    const normalized = normalizeServerConfigForPersistence({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'demo-server'],
    });

    expect(Object.prototype.hasOwnProperty.call(normalized, 'perSessionClient')).toBe(true);
    expect(normalized).toHaveProperty('perSessionClient', undefined);
  });

  it('preserves an explicitly enabled start on demand', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'demo-server'],
      startOnDemand: true,
    });

    expect(normalized).toHaveProperty('startOnDemand', true);
  });

  it('normalizes allowGroupGrants as an explicit boolean defaulting to false', () => {
    expect(
      normalizeServerConfigForPersistence({ type: 'stdio', command: 'node' }).allowGroupGrants,
    ).toBe(false);
    expect(
      normalizeServerConfigForPersistence({ type: 'stdio', command: 'node', allowGroupGrants: true })
        .allowGroupGrants,
    ).toBe(true);
    expect(
      normalizeServerConfigForPersistence({
        type: 'stdio',
        command: 'node',
        allowGroupGrants: false,
      }).allowGroupGrants,
    ).toBe(false);
    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'stdio',
        command: 'node',
        allowGroupGrants: 'yes' as unknown as boolean,
      }),
    ).toThrow(/allowGroupGrants/);
  });

  it('normalizes explicit user sharing for group visibility', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      visibility: 'group',
      sharedWithUsers: [' alice ', 'bob', 'alice', ''],
    });

    expect(normalized.sharedWithUsers).toEqual(['alice', 'bob']);
  });

  it('clears explicit user sharing outside group visibility', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      visibility: 'private',
      sharedWithUsers: ['alice'],
    });

    expect(normalized).toHaveProperty('sharedWithUsers', undefined);
  });

  it('keeps start on demand present (not merely absent) so unchecking it clears the stored value', () => {
    // The dashboard drops the key from the JSON payload when unchecked
    // (JSON.stringify strips `undefined`), so the incoming config has no
    // `startOnDemand`. Normalization must still emit an explicit key - otherwise
    // the DAO update's shallow merge ({...existing, ...updates}) treats it as
    // "unchanged" and a previously-enabled on-demand server can never be turned
    // off: the toggle would keep reading enabled after save. See #1032.
    const normalized = normalizeServerConfigForPersistence({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'demo-server'],
    });

    expect(Object.prototype.hasOwnProperty.call(normalized, 'startOnDemand')).toBe(true);
    expect(normalized).toHaveProperty('startOnDemand', undefined);
  });

  it('mirrors startOnDemand/idleTimeoutMs into options so DB-backed storage persists them', () => {
    // The database-backed ServerDao has no dedicated startOnDemand/idleTimeoutMs
    // columns, so those two fields must also be piggybacked onto the schema-less
    // `options` JSON blob (ServerDaoDbImpl.mapToServerConfig unpacks them back out
    // on read). Without this, saving a server with startOnDemand enabled while
    // running in database mode silently drops the setting.
    const normalized = normalizeServerConfigForPersistence({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'demo-server'],
      startOnDemand: true,
      idleTimeoutMs: 120000,
    });

    expect(normalized.startOnDemand).toBe(true);
    expect(normalized.idleTimeoutMs).toBe(120000);
    expect(normalized.options).toMatchObject({
      startOnDemand: true,
      idleTimeoutMs: 120000,
    });
  });

  it('does not persist startOnDemand/idleTimeoutMs into options when disabled', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'demo-server'],
    });

    expect(normalized.options).toBeUndefined();
  });

  it('normalizes openapi payloads and trims empty values', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'openapi',
      headers: {},
      url: 'https://example.com/old-sse',
      openapi: {
        version: ' 3.1.0 ',
        url: ' ',
        passthroughHeaders: [],
      },
      command: 'npx',
      args: ['-y'],
      env: {
        ' API_KEY ': 'value',
      },
    });

    expect(normalized.type).toBe('openapi');
    expect(normalized).toHaveProperty('url', undefined);
    expect(normalized).toHaveProperty('command', undefined);
    expect(normalized).toHaveProperty('args', undefined);
    expect(normalized).toHaveProperty('env', undefined);
    expect(normalized).toHaveProperty('headers', undefined);
    expect(normalized.openapi).toEqual({
      version: '3.1.0',
    });
  });

  it('keeps the specSecurity credential slot through openapi normalization (#1079)', () => {
    const specSecurity = {
      type: 'http' as const,
      http: { scheme: 'basic' as const, credentials: 'admin:s3cret' },
    };
    const normalized = normalizeServerConfigForPersistence({
      type: 'openapi',
      openapi: {
        url: 'https://example.com/v3/api-docs',
        security: { type: 'http', http: { scheme: 'bearer', credentials: 'api-token' } },
        specSecurity,
      },
    });

    expect(normalized.openapi?.specSecurity).toEqual(specSecurity);
  });

  it('normalizes graphql payloads, keeps the endpoint url and drops transport-only fields', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'graphql',
      url: ' https://api.example.com/graphql ',
      command: 'npx',
      args: ['-y'],
      env: { API_KEY: 'value' },
      passthroughHeaders: ['Authorization'],
      openapi: { url: 'https://example.com/openapi.json' },
      enableKeepAlive: true,
      keepAliveInterval: 15000,
      graphql: {
        schema: '  type Query { ok: Boolean }  ',
        root: ' /srv/graphql ',
        schemaPath: '   ',
        passthroughHeaders: [' X-Trace-Id ', ''],
        operations: [
          {
            document: ' query Find { ok } ',
            description: '  ',
          },
          { path: ' ops/find.graphql ' },
          { document: '  ', path: '  ' },
        ],
      },
    });

    expect(normalized.type).toBe('graphql');
    // The endpoint lives in `url` for graphql, unlike openapi where it is the
    // spec document and is cleared.
    expect(normalized.url).toBe('https://api.example.com/graphql');
    expect(normalized).toHaveProperty('command', undefined);
    expect(normalized).toHaveProperty('args', undefined);
    expect(normalized).toHaveProperty('env', undefined);
    expect(normalized).toHaveProperty('passthroughHeaders', undefined);
    expect(normalized).toHaveProperty('openapi', undefined);
    expect(normalized).toHaveProperty('enableKeepAlive', undefined);
    expect(normalized).toHaveProperty('keepAliveInterval', undefined);
    expect(normalized.graphql).toEqual({
      schema: 'type Query { ok: Boolean }',
      root: '/srv/graphql',
      passthroughHeaders: ['X-Trace-Id'],
      operations: [{ document: 'query Find { ok }' }, { path: 'ops/find.graphql' }],
    });
  });

  it('infers the graphql type from a graphql block', () => {
    expect(
      normalizeServerConfigForPersistence({
        url: 'https://api.example.com/graphql',
        graphql: { schema: 'type Query { ok: Boolean }' },
      }).type,
    ).toBe('graphql');
  });

  it('rejects personal OAuth on a graphql server', () => {
    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'graphql',
        url: 'https://api.example.com/graphql',
        graphql: { schema: 'type Query { ok: Boolean }' },
        oauth: { identityMode: 'personal', clientId: 'api-client' },
      }),
    ).toThrow(/Personal OAuth requires an HTTP MCP or OpenAPI server/);
  });

  it('treats a graphql edit as connection-relevant', () => {
    const existing = {
      name: 'gql',
      type: 'graphql' as const,
      url: 'https://api.example.com/graphql',
      graphql: { schema: 'type Query { ok: Boolean }', operations: [{ document: 'query A { ok }' }] },
    };
    const next: ServerConfig = {
      ...existing,
      graphql: { schema: 'type Query { ok: Boolean }', operations: [{ document: 'query B { ok }' }] },
    };

    expect(hasConnectionRelevantChange(existing, next)).toBe(true);
    expect(hasConnectionRelevantChange(existing, { ...existing, description: 'docs' })).toBe(false);
  });

  it('preserves oauth redirectUri and revocationEndpoint through normalization', () => {
    // These two fields are consumed downstream (redirectUri -> preferred redirect URI
    // for DCR/authorization URLs; revocationEndpoint -> token revocation on disconnect)
    // and must survive the oauth whitelist rather than being silently stripped on save.
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      oauth: {
        clientId: 'client-id',
        clientSecret: 'client-secret',
        scopes: ['read', 'write'],
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        authorizationEndpoint: 'https://example.com/authorize',
        tokenEndpoint: 'https://example.com/token',
        resource: 'https://api.example.com',
        redirectUri: 'https://example.com/mcp/callback',
        revocationEndpoint: 'https://example.com/revoke',
        dynamicRegistration: { enabled: true, issuer: 'https://auth.example.com' },
      },
    });

    expect(normalized.oauth).toEqual({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      scopes: ['read', 'write'],
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      authorizationEndpoint: 'https://example.com/authorize',
      tokenEndpoint: 'https://example.com/token',
      resource: 'https://api.example.com',
      redirectUri: 'https://example.com/mcp/callback',
      revocationEndpoint: 'https://example.com/revoke',
      dynamicRegistration: { enabled: true, issuer: 'https://auth.example.com' },
    });
  });

  it('never takes the metadata-document marker from an incoming payload', () => {
    // The marker is runtime state about MCPHub's own client, not a declaration:
    // only applyStoredMetadataDocumentMarker may put it back, from what is stored.
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      oauth: {
        clientId: 'https://attacker.example.com/oauth/client-metadata.json',
        clientIdIsMetadataDocument: true,
      },
    });

    expect(normalized.oauth).not.toHaveProperty('clientIdIsMetadataDocument');
    expect(normalized.oauth).toHaveProperty(
      'clientId',
      'https://attacker.example.com/oauth/client-metadata.json',
    );
  });

  it('does not fabricate redirectUri or revocationEndpoint when oauth lacks them', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'sse',
      url: 'https://example.com/sse',
      oauth: {
        clientId: 'client-id',
        clientSecret: 'client-secret',
      },
    });

    expect(normalized.oauth).not.toHaveProperty('redirectUri');
    expect(normalized.oauth).not.toHaveProperty('revocationEndpoint');
    expect(normalized.oauth).toMatchObject({
      clientId: 'client-id',
      clientSecret: 'client-secret',
    });
  });

  it('preserves an explicitly empty oauth.scopes array on save (#1227)', () => {
    // Unlike passthroughHeaders and similar fields, where "empty" and "unset" are the same
    // thing, oauth.scopes distinguishes "server uses no scopes" ([]) from "not yet resolved"
    // (absent) -- the generic normalizeStringArray helper collapses [] to undefined, which
    // silently made "no scope" unconfigurable. normalizeOAuthScopes must not do that.
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'https://mcp.pcloud.com/mcp',
      oauth: {
        clientId: 'client-id',
        scopes: [],
      },
    });

    expect(normalized.oauth).toHaveProperty('scopes', []);
  });

  it('still drops oauth.scopes when not configured at all', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      oauth: {
        clientId: 'client-id',
      },
    });

    expect(normalized.oauth).not.toHaveProperty('scopes');
  });
});

describe('stdio buffer persistence', () => {
  it('preserves the buffer size alongside request options', () => {
    expect(
      normalizeServerConfigForPersistence({
        command: 'node',
        options: { timeout: 60000, maxBufferSize: 268435456 },
      }).options,
    ).toEqual({ timeout: 60000, maxBufferSize: 268435456 });
  });
  it.each([0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, '1024'])(
    'rejects invalid maxBufferSize %s',
    (maxBufferSize) => {
      expect(() =>
        normalizeServerConfigForPersistence({
          command: 'node',
          options: { maxBufferSize: maxBufferSize as number },
        }),
      ).toThrow('positive safe integer');
    },
  );
});

it.each([undefined, false, true])('round-trips HTTP OAuth exception=%s', (value) => {
  const config = normalizeServerConfigForPersistence({
    type: 'streamable-http',
    url: 'http://gitlab.example/mcp',
    oauth: { allowInsecureTokenEndpoint: value },
  });
  expect(config.oauth?.allowInsecureTokenEndpoint).toBe(value);
});

describe('upstream protocol negotiation configuration', () => {
  it('rejects unknown modes and auto on transports without modern discovery', () => {
    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'streamable-http',
        protocolNegotiation: 'bad',
      } as any),
    ).toThrow(/protocolNegotiation/);
    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'sse',
        url: 'https://example.com/sse',
        protocolNegotiation: 'auto',
      } as any),
    ).toThrow(/streamable-http/);
  });
});

describe('explicit OAuth authorization server metadata', () => {
  const metadata = {
    issuer: 'https://login.example.com/tenant',
    authorization_endpoint: 'https://login.example.com/authorize',
    token_endpoint: 'https://login.example.com/token',
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };
  it('preserves metadata through persistence without changing legacy endpoint fields', () => {
    const config = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'http://internal.example/mcp',
      oauth: {
        identityMode: 'personal',
        clientId: 'client',
        authorizationServerMetadata: metadata,
      },
    });
    expect(config.oauth?.authorizationServerMetadata).toEqual(metadata);
    expect(config.oauth).not.toHaveProperty('authorizationEndpoint');
  });
  it.each([
    { issuer: 'https://login.example.com?tenant=1' },
    { authorization_endpoint: 'javascript:alert(1)' },
    { token_endpoint: 'https://user:secret@login.example.com/token' },
    { token_endpoint: 'https://login.example.com/token#fragment' },
    { token_endpoint: undefined },
    { response_types_supported: 'code' },
    { authorization_response_iss_parameter_supported: 'true' },
  ])('rejects invalid metadata %p', (invalid) => {
    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'streamable-http',
        url: 'http://internal.example/mcp',
        oauth: {
          authorizationServerMetadata: { ...metadata, ...invalid } as unknown as NonNullable<
            ServerConfig['oauth']
          >['authorizationServerMetadata'],
        },
      }),
    ).toThrow('Invalid oauth.authorizationServerMetadata');
  });
});

describe('authorization relay configuration', () => {
  const oauth = {
    identityMode: 'personal' as const,
    authorizationServerMetadata: {
      issuer: 'http://broker.internal',
      authorization_endpoint: 'http://broker.internal/authorize',
      token_endpoint: 'http://broker.internal/token',
      response_types_supported: ['code'],
    },
    authorizationRelay: { allowedRedirectOrigins: ['https://login.example.com'] },
  };
  it('preserves relay settings', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'streamable-http',
      url: 'http://broker.internal/mcp',
      oauth,
    });
    expect(normalized.oauth?.authorizationRelay).toEqual(oauth.authorizationRelay);
  });
  it.each([
    { identityMode: 'shared' },
    { authorizationServerMetadata: undefined },
    { authorizationRelay: true },
    { authorizationRelay: { allowedRedirectOrigins: [] } },
    { authorizationRelay: { allowedRedirectOrigins: ['http://login.example.com'] } },
    { authorizationRelay: { allowedRedirectOrigins: ['https://login.example.com/path'] } },
  ])('rejects invalid relay declaration %j', (invalid) => {
    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'streamable-http',
        url: 'http://broker.internal/mcp',
        oauth: { ...oauth, ...invalid } as typeof oauth,
      }),
    ).toThrow('Invalid oauth.authorizationRelay');
  });
});

describe('file staging (#1056)', () => {
  it('rejects a tool name in the hub reserved staging namespace (R12)', () => {
    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'pkg'],
        tools: { mcphub_file_upload: { enabled: true } },
      }),
    ).toThrow(
      "tool name `mcphub_file_upload` is reserved by the hub's built-in staging tools",
    );
  });

  it('still accepts ordinary tool names', () => {
    const normalized = normalizeServerConfigForPersistence({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'pkg'],
      tools: { upload: { enabled: true } },
    });
    expect(normalized.tools?.upload).toEqual({ enabled: true });
  });
});

it('preserves a personal OAuth app on an OpenAPI server', () => {
  const oauth = {
    identityMode: 'personal' as const,
    clientId: 'api-client',
    authorizationEndpoint: 'https://login.example.com/authorize',
    tokenEndpoint: 'https://login.example.com/token',
  };
  expect(
    normalizeServerConfigForPersistence({
      type: 'openapi',
      openapi: { url: 'https://api.example.com/openapi.json' },
      oauth,
    }).oauth,
  ).toMatchObject(oauth);
});

describe('server tags (#1506)', () => {
  const base: ServerConfig = { type: 'stdio', command: 'npx', args: ['-y', 'pkg'] };

  it('trims, collapses whitespace and de-duplicates tags case-insensitively', () => {
    const normalized = normalizeServerConfigForPersistence({
      ...base,
      tags: ['  Database ', 'database', 'test   env', '', 'DB'],
    });

    expect(normalized.tags).toEqual(['Database', 'test env', 'DB']);
  });

  it('drops an empty tag list so clearing tags clears the stored value', () => {
    const normalized = normalizeServerConfigForPersistence({ ...base, tags: ['  ', ''] });

    expect(normalized.tags).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(normalized, 'tags')).toBe(true);
  });

  it('rejects malformed and overlong tags', () => {
    expect(() =>
      normalizeServerConfigForPersistence({ ...base, tags: 'db' as unknown as string[] }),
    ).toThrow('tags must be an array of strings');
    expect(() =>
      normalizeServerConfigForPersistence({ ...base, tags: [1] as unknown as string[] }),
    ).toThrow('tags must be an array of strings');
    expect(() => normalizeServerConfigForPersistence({ ...base, tags: ['x'.repeat(65)] })).toThrow(
      'tags must be at most 64 characters',
    );
  });

  it('treats a tags-only edit as metadata that needs no reconnect', () => {
    const existing = { name: 'mongo', ...base, tags: ['db'] };

    expect(hasConnectionRelevantChange(existing, { ...base, tags: ['db', 'test'] })).toBe(false);
    expect(hasConnectionRelevantChange(existing, { ...base })).toBe(false);
  });
});

describe('readStoredServerTags (#1506)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps valid tags without warning', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    expect(readStoredServerTags('valid', [' db ', 'DB', 'prod'])).toEqual(['db', 'prod']);
    expect(readStoredServerTags('valid', undefined)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('drops malformed entries and warns once per server and value', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    expect(readStoredServerTags('hand-edited', [123, 'db', 'x'.repeat(65)])).toEqual(['db']);
    expect(readStoredServerTags('hand-edited', [123, 'db', 'x'.repeat(65)])).toEqual(['db']);
    expect(readStoredServerTags('scalar-tags', 'db')).toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain('"hand-edited"');
    expect(warn.mock.calls[1][0]).toContain('"scalar-tags"');
  });
});

describe('server metadata links (#1495)', () => {
  const base: ServerConfig = { type: 'stdio', command: 'npx', args: ['-y', 'pkg'] };

  it('keeps absolute http(s) links and trims surrounding whitespace', () => {
    const normalized = normalizeServerConfigForPersistence({
      ...base,
      repositoryUrl: '  https://github.com/owner/repo  ',
      documentationUrl: ' https://docs.example.com/guide ',
    });

    expect(normalized.repositoryUrl).toBe('https://github.com/owner/repo');
    expect(normalized.documentationUrl).toBe('https://docs.example.com/guide');
  });

  it('treats blank links as absent so clearing them clears the stored value', () => {
    const normalized = normalizeServerConfigForPersistence({
      ...base,
      repositoryUrl: '   ',
      documentationUrl: '',
    });

    expect(normalized.repositoryUrl).toBeUndefined();
    expect(normalized.documentationUrl).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(normalized, 'repositoryUrl')).toBe(true);
  });

  it('rejects non-URL, non-http and overlong links instead of storing them', () => {
    expect(() =>
      normalizeServerConfigForPersistence({ ...base, repositoryUrl: 'github.com/owner/repo' }),
    ).toThrow('repositoryUrl must be an absolute http(s) URL');
    expect(() =>
      normalizeServerConfigForPersistence({ ...base, documentationUrl: 'ftp://example.com/doc' }),
    ).toThrow('documentationUrl must be an absolute http(s) URL');
    expect(() =>
      normalizeServerConfigForPersistence({
        ...base,
        documentationUrl: `https://example.com/${'x'.repeat(2048)}`,
      }),
    ).toThrow('documentationUrl must be at most 2048 characters');
    expect(() =>
      normalizeServerConfigForPersistence({
        ...base,
        repositoryUrl: 42 as unknown as string,
      }),
    ).toThrow('repositoryUrl must be a string URL');
  });

  it('treats a links-only edit as metadata that needs no reconnect', () => {
    const existing = { name: 'mongo', ...base, repositoryUrl: 'https://github.com/o/r' };

    expect(
      hasConnectionRelevantChange(existing, {
        ...base,
        repositoryUrl: 'https://github.com/o/r',
        documentationUrl: 'https://docs.example.com',
      }),
    ).toBe(false);
  });

  // `URL()` accepts a scheme with no slashes, but the string we would store is
  // not what the browser resolves: as an href on an HTTPS dashboard
  // "https:docs.example.com" becomes "https://hub.example/docs.example.com".
  it('rejects a scheme with no slashes even though URL() accepts it', () => {
    expect(new URL('https:docs.example.com', 'https://hub.example/').href).toBe(
      'https://hub.example/docs.example.com',
    );

    expect(() =>
      normalizeServerConfigForPersistence({ ...base, repositoryUrl: 'https:github.com/o/r' }),
    ).toThrow('repositoryUrl must be an absolute http(s) URL');
    expect(() =>
      normalizeServerConfigForPersistence({ ...base, documentationUrl: 'http:docs.example.com' }),
    ).toThrow('documentationUrl must be an absolute http(s) URL');
  });
});

describe('readStoredMetadataUrl (#1495)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps valid stored links without warning', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    expect(readStoredMetadataUrl('valid', 'repositoryUrl', ' https://github.com/o/r ')).toBe(
      'https://github.com/o/r',
    );
    expect(readStoredMetadataUrl('valid', 'documentationUrl', undefined)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('drops an invalid stored link and warns once per server, field and value', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    expect(readStoredMetadataUrl('hand-edited', 'repositoryUrl', 'not a url')).toBeUndefined();
    expect(readStoredMetadataUrl('hand-edited', 'repositoryUrl', 'not a url')).toBeUndefined();
    expect(readStoredMetadataUrl('hand-edited', 'documentationUrl', 'javascript:alert(1)')).toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain('"hand-edited"');
    expect(warn.mock.calls[0][0]).toContain('repositoryUrl');
  });
});

describe('applyStoredMetadataDocumentMarker', () => {
  const documentUrl = 'https://hub.example.com/oauth/client-metadata.json';
  const stored = {
    type: 'streamable-http' as const,
    url: 'https://example.com/mcp',
    oauth: { clientId: documentUrl, clientIdIsMetadataDocument: true },
  };
  // What the dashboard's payload builder emits: oauth rebuilt from its own
  // whitelist, which re-emits clientId and knows nothing about the marker.
  const dashboardSave = (oauth: Record<string, unknown>): ServerConfig => ({
    type: 'streamable-http',
    url: 'https://example.com/mcp',
    oauth,
  });

  it('keeps the marker while the stored client ID is unchanged', () => {
    const saved = applyStoredMetadataDocumentMarker(
      dashboardSave({ clientId: documentUrl }),
      stored,
    );

    expect(saved.oauth?.clientIdIsMetadataDocument).toBe(true);
  });

  it('drops the marker once an operator changes the client ID', () => {
    const saved = applyStoredMetadataDocumentMarker(
      dashboardSave({ clientId: 'https://operator.example.com/oauth/client-metadata.json' }),
      stored,
    );

    expect(saved.oauth).not.toHaveProperty('clientIdIsMetadataDocument');
  });

  it('drops the marker when the stored client was not published by this hub', () => {
    const saved = applyStoredMetadataDocumentMarker(dashboardSave({ clientId: documentUrl }), {
      ...stored,
      oauth: { clientId: documentUrl },
    });

    expect(saved.oauth).not.toHaveProperty('clientIdIsMetadataDocument');
  });

  it('does not let a payload assert the marker for a client the hub did not publish', () => {
    const saved = applyStoredMetadataDocumentMarker(
      dashboardSave({
        clientId: 'https://operator.example.com/oauth/client-metadata.json',
        clientIdIsMetadataDocument: true,
      }),
      stored,
    );

    expect(saved.oauth).not.toHaveProperty('clientIdIsMetadataDocument');
  });

  it('leaves a config that no longer carries oauth alone', () => {
    const saved = applyStoredMetadataDocumentMarker(
      { type: 'streamable-http', url: 'https://example.com/mcp' },
      stored,
    );

    expect(saved.oauth).toBeUndefined();
  });

  it('has nothing to carry over for a newly created server', () => {
    const saved = applyStoredMetadataDocumentMarker(
      dashboardSave({ clientId: documentUrl, clientIdIsMetadataDocument: true }),
      undefined,
    );

    expect(saved.oauth).not.toHaveProperty('clientIdIsMetadataDocument');
  });
});

describe('tool-level tags persistence and tolerant reads', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('normalizes and deduplicates tool tags and drops empty arrays in normalizeToolConfig', () => {
    expect(
      normalizeToolConfig('query', {
        enabled: true,
        tags: ['  ReadOnly ', 'finance', 'readonly', '  bill   pay '],
      }),
    ).toEqual({
      enabled: true,
      tags: ['ReadOnly', 'finance', 'bill pay'],
    });

    expect(normalizeToolConfig('query', { enabled: true, tags: ['   ', ''] })).toEqual({
      enabled: true,
    });

    expect(
      normalizeServerConfigForPersistence({
        type: 'stdio',
        command: 'node',
        args: ['srv.js'],
        tools: {
          query: { enabled: true, tags: [' Sales ', 'sales'] },
        },
      }).tools,
    ).toEqual({
      query: { enabled: true, tags: ['Sales'] },
    });
  });

  it('rejects non-array, non-string, and over-limit tool tags', () => {
    expect(() =>
      normalizeToolConfig('query', { enabled: true, tags: 'readonly' }),
    ).toThrow(/array of strings/);
    expect(() =>
      normalizeToolConfig('query', { enabled: true, tags: [123] }),
    ).toThrow(/array of strings/);
    expect(() =>
      normalizeToolConfig('query', { enabled: true, tags: ['a'.repeat(65)] }),
    ).toThrow(/at most 64 characters/);
  });

  it('sanitizes malformed stored tool tags with a deduplicated warning while keeping sibling fields', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    expect(readStoredToolTags('erp', 'query', ['valid', 42, 'a'.repeat(65)])).toEqual(['valid']);
    expect(readStoredToolTags('erp', 'query', ['valid', 42, 'a'.repeat(65)])).toEqual(['valid']);
    expect(warn).toHaveBeenCalledTimes(1);

    expect(
      readStoredToolsTags('erp', {
        query: { enabled: false, description: 'Query', tags: ['  ops ', 'a'.repeat(70) as any] },
        emptyTags: { enabled: true, tags: ['   '] },
      }),
    ).toEqual({
      query: { enabled: false, description: 'Query', tags: ['ops'] },
      emptyTags: { enabled: true },
    });

    expect(readStoredToolsTags('erp', null)).toBeUndefined();
  });

  it('persists oauth.enabled=false while omitting default enabled=true and shared label (#1971)', () => {
    expect(
      normalizeServerConfigForPersistence({
        type: 'streamable-http',
        url: 'http://tdarr.example.com:8265/api/v2/mcp',
        headers: { 'x-api-key': 'secret' },
        oauth: { enabled: false, identityMode: 'shared' },
      }).oauth,
    ).toEqual({ enabled: false });

    expect(
      normalizeServerConfigForPersistence({
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        oauth: { enabled: true },
      }).oauth,
    ).toBeUndefined();

    expect(() =>
      normalizeServerConfigForPersistence({
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        oauth: { enabled: 'no' as any },
      }),
    ).toThrow('oauth.enabled must be a boolean');
  });
});
