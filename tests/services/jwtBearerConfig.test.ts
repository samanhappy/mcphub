import {
  resetJwtBearerConfigStateForTests,
  resolveJwtBearerConfig,
} from '../../src/services/jwtBearerConfig.js';
import type { SystemConfig } from '../../src/types/index.js';

const ENV_KEYS = [
  'OAUTH_JWT_BEARER_ENABLED',
  'OAUTH_JWT_BEARER_ISSUERS',
  'OAUTH_JWT_BEARER_ALLOWED_RESOURCES',
  'OAUTH_JWT_BEARER_ALGORITHMS',
  'OAUTH_JWT_BEARER_ACCESS_TOKEN_LIFETIME',
];

const issuer = (overrides: Record<string, unknown> = {}) => ({
  issuer: 'https://idp.example.com/issuers/a',
  allowedClientIds: ['https://client.example.com/metadata'],
  userMapping: { by: 'email', emailDomains: ['Example.com'] },
  ...overrides,
});

const settings = (jwtBearer: Record<string, unknown>): SystemConfig =>
  ({ oauthServer: { jwtBearer } }) as SystemConfig;

describe('resolveJwtBearerConfig', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    resetJwtBearerConfigStateForTests();
  });
  afterAll(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  it('is disabled by default', () => {
    expect(resolveJwtBearerConfig(null).enabled).toBe(false);
    expect(resolveJwtBearerConfig(settings({ issuers: [issuer()] })).enabled).toBe(false);
  });

  it('reads the settings file with safe defaults', () => {
    const config = resolveJwtBearerConfig(settings({ enabled: true, issuers: [issuer()] }));
    expect(config).toEqual({
      enabled: true,
      issuers: [
        {
          issuer: 'https://idp.example.com/issuers/a',
          allowedClientIds: ['https://client.example.com/metadata'],
          emailDomains: ['example.com'],
          requireSsoUser: true,
          requiredAmr: [],
        },
      ],
      allowedResources: [],
      accessTokenLifetime: 3600,
      algorithms: ['ES256', 'RS256'],
    });
  });

  it('lets environment variables override the settings file', () => {
    process.env.OAUTH_JWT_BEARER_ENABLED = 'true';
    process.env.OAUTH_JWT_BEARER_ISSUERS = JSON.stringify([
      issuer({ issuer: 'https://env.example.com/i', requiredAmr: ['mfa'], maxAuthAgeSeconds: 600 }),
    ]);
    process.env.OAUTH_JWT_BEARER_ALLOWED_RESOURCES =
      'https://hub.example.com/mcp,https://hub.example.com/mcp/team';
    process.env.OAUTH_JWT_BEARER_ACCESS_TOKEN_LIFETIME = '900';
    const config = resolveJwtBearerConfig(settings({ enabled: false, issuers: [issuer()] }));
    expect(config.enabled).toBe(true);
    expect(config.issuers[0]).toMatchObject({
      issuer: 'https://env.example.com/i',
      requiredAmr: ['mfa'],
      maxAuthAgeSeconds: 600,
    });
    expect(config.allowedResources).toEqual([
      'https://hub.example.com/mcp',
      'https://hub.example.com/mcp/team',
    ]);
    expect(config.accessTokenLifetime).toBe(900);
  });

  it.each([
    ['invalid JSON in the environment', () => (process.env.OAUTH_JWT_BEARER_ISSUERS = '[{')],
    ['no issuer', () => (process.env.OAUTH_JWT_BEARER_ISSUERS = '[]')],
    ['a plain http issuer', () => setIssuers(issuer({ issuer: 'http://idp.example.com/i' }))],
    [
      'an issuer with a query',
      () => setIssuers(issuer({ issuer: 'https://idp.example.com/?a=1' })),
    ],
    ['no allowed client', () => setIssuers(issuer({ allowedClientIds: [] }))],
    ['another mapping rule', () => setIssuers(issuer({ userMapping: { by: 'username' } }))],
    [
      'no email domain',
      () => setIssuers(issuer({ userMapping: { by: 'email', emailDomains: [] } })),
    ],
    [
      'an address instead of a domain',
      () => setIssuers(issuer({ userMapping: { by: 'email', emailDomains: ['a@example.com'] } })),
    ],
    ['a duplicate issuer', () => setIssuers(issuer(), issuer())],
    ['a symmetric algorithm', () => (process.env.OAUTH_JWT_BEARER_ALGORITHMS = 'HS256')],
    ['a relative resource', () => (process.env.OAUTH_JWT_BEARER_ALLOWED_RESOURCES = '/mcp')],
    ['a negative lifetime', () => (process.env.OAUTH_JWT_BEARER_ACCESS_TOKEN_LIFETIME = '-1')],
    ['a zero maximum age', () => setIssuers(issuer({ maxAuthAgeSeconds: 0 }))],
  ])('fails closed on %s', (_label, apply) => {
    process.env.OAUTH_JWT_BEARER_ENABLED = 'true';
    process.env.OAUTH_JWT_BEARER_ISSUERS = JSON.stringify([issuer()]);
    apply();
    expect(resolveJwtBearerConfig(null).enabled).toBe(false);
  });

  it.each([
    ['a non-string resource', { allowedResources: [123] }],
    ['an empty resource entry', { allowedResources: ['https://hub.example.com/mcp', ''] }],
    ['a resource string instead of a list', { allowedResources: 'https://hub.example.com/mcp' }],
    ['a non-string algorithm', { algorithms: [256] }],
    ['an algorithm string instead of a list', { algorithms: 'ES256' }],
  ])('fails closed on %s in the settings file instead of applying the default', (_l, extra) => {
    const config = resolveJwtBearerConfig(
      settings({ enabled: true, issuers: [issuer()], ...extra }),
    );
    expect(config.enabled).toBe(false);
  });

  it.each([
    ['OAUTH_JWT_BEARER_ALLOWED_RESOURCES', '[123]'],
    ['OAUTH_JWT_BEARER_ALLOWED_RESOURCES', '["https://hub.example.com/mcp"'],
    ['OAUTH_JWT_BEARER_ALLOWED_RESOURCES', 'https://hub.example.com/mcp,,'],
    ['OAUTH_JWT_BEARER_ALGORITHMS', '[1]'],
    ['OAUTH_JWT_BEARER_ALGORITHMS', '[ES256'],
  ])('fails closed on malformed %s=%s instead of using the settings file', (name, value) => {
    process.env.OAUTH_JWT_BEARER_ENABLED = 'true';
    process.env[name] = value;
    const config = resolveJwtBearerConfig(
      settings({
        issuers: [issuer()],
        allowedResources: ['https://hub.example.com/mcp'],
        algorithms: ['ES256'],
      }),
    );
    expect(config.enabled).toBe(false);
  });

  it('expands environment variable references in list entries', () => {
    process.env.JWT_BEARER_TEST_HUB = 'https://hub.example.com';
    const config = resolveJwtBearerConfig(
      settings({
        enabled: true,
        issuers: [issuer()],
        allowedResources: ['${JWT_BEARER_TEST_HUB}/mcp'],
      }),
    );
    delete process.env.JWT_BEARER_TEST_HUB;
    expect(config.allowedResources).toEqual(['https://hub.example.com/mcp']);
  });

  it('reads a JSON list from the environment', () => {
    process.env.OAUTH_JWT_BEARER_ENABLED = 'true';
    setIssuers(issuer());
    process.env.OAUTH_JWT_BEARER_ALLOWED_RESOURCES = '["https://hub.example.com/mcp/*"]';
    process.env.OAUTH_JWT_BEARER_ALGORITHMS = '["ES256"]';
    const config = resolveJwtBearerConfig(null);
    expect(config.allowedResources).toEqual(['https://hub.example.com/mcp/*']);
    expect(config.algorithms).toEqual(['ES256']);
  });

  it('accepts route prefixes ending in /* and rejects other wildcards', () => {
    process.env.OAUTH_JWT_BEARER_ENABLED = 'true';
    setIssuers(issuer());
    process.env.OAUTH_JWT_BEARER_ALLOWED_RESOURCES =
      'https://hub.example.com/mcp,https://hub.example.com/mcp/*';
    expect(resolveJwtBearerConfig(null).allowedResources).toEqual([
      'https://hub.example.com/mcp',
      'https://hub.example.com/mcp/*',
    ]);
    resetJwtBearerConfigStateForTests();
    process.env.OAUTH_JWT_BEARER_ALLOWED_RESOURCES = 'https://hub.example.com/*/mcp';
    expect(resolveJwtBearerConfig(null).enabled).toBe(false);
  });

  it('treats an empty lifetime variable as unset', () => {
    process.env.OAUTH_JWT_BEARER_ENABLED = 'true';
    setIssuers(issuer());
    process.env.OAUTH_JWT_BEARER_ACCESS_TOKEN_LIFETIME = '';
    const config = resolveJwtBearerConfig(null);
    expect(config.enabled).toBe(true);
    expect(config.accessTokenLifetime).toBe(3600);
  });

  it('accepts a loopback http issuer for local testing', () => {
    process.env.OAUTH_JWT_BEARER_ENABLED = 'true';
    setIssuers(issuer({ issuer: 'http://127.0.0.1:8080/issuer' }));
    expect(resolveJwtBearerConfig(null).enabled).toBe(true);
  });
});

function setIssuers(...entries: unknown[]) {
  process.env.OAUTH_JWT_BEARER_ISSUERS = JSON.stringify(entries);
}
