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
