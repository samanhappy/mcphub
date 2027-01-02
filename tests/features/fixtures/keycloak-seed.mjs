import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const outDir = process.argv[2];
if (!outDir) {
  console.error('Usage: node tests/ee/fixtures/keycloak-seed.mjs <output-dir>');
  process.exit(1);
}

const secretBase = process.env.MCPHUB_EE_KC_SECRET;
const userPassword = process.env.MCPHUB_EE_KC_PASSWORD;
if (!secretBase || !userPassword) {
  console.error('Missing MCPHUB_EE_KC_SECRET or MCPHUB_EE_KC_PASSWORD');
  process.exit(1);
}

const audienceMapper = (name, includedClientAudience) => ({
  name,
  protocol: 'openid-connect',
  protocolMapper: 'oidc-audience-mapper',
  consentRequired: false,
  config: {
    'included.client.audience': includedClientAudience,
    'id.token.claim': 'false',
    'access.token.claim': 'true',
    'lightweight.claim': 'false',
    'introspection.token.claim': 'true',
  },
});

const subMapper = {
  name: 'subject',
  protocol: 'openid-connect',
  protocolMapper: 'oidc-sub-mapper',
  consentRequired: false,
  config: {
    'access.token.claim': 'true',
    'introspection.token.claim': 'true',
  },
};

const usernameMapper = {
  name: 'username',
  protocol: 'openid-connect',
  protocolMapper: 'oidc-usermodel-attribute-mapper',
  consentRequired: false,
  config: {
    'user.attribute': 'username',
    'claim.name': 'preferred_username',
    'jsonType.label': 'String',
    'id.token.claim': 'true',
    'access.token.claim': 'true',
    'userinfo.token.claim': 'true',
    'introspection.token.claim': 'true',
  },
};

const realm = {
  realm: 'mcphub-test',
  enabled: true,
  sslRequired: 'none',
  accessTokenLifespan: 300,
  ssoSessionIdleTimeout: 1800,
  ssoSessionMaxLifespan: 3600,
  clientScopes: [
    {
      name: 'identity-claims',
      description: 'Core sub and preferred_username claims',
      protocol: 'openid-connect',
      attributes: {
        'include.in.token.scope': 'false',
        'display.on.consent.screen': 'false',
      },
      protocolMappers: [subMapper, usernameMapper],
    },
    {
      name: 'mcp:invoke',
      description: 'Invoke MCPHub federated endpoint',
      protocol: 'openid-connect',
      attributes: {
        'include.in.token.scope': 'true',
        'display.on.consent.screen': 'false',
      },
      protocolMappers: [audienceMapper('mcphub-audience', 'mcphub')],
    },
    {
      name: 'tools:read',
      description: 'Read/invoke protected-tools downstream MCP server',
      protocol: 'openid-connect',
      attributes: {
        'include.in.token.scope': 'true',
        'display.on.consent.screen': 'false',
      },
      protocolMappers: [audienceMapper('protected-tools-audience', 'protected-tools')],
    },
    {
      name: 'other:read',
      description: 'Unauthorized downstream target scope',
      protocol: 'openid-connect',
      attributes: {
        'include.in.token.scope': 'true',
        'display.on.consent.screen': 'false',
      },
      protocolMappers: [audienceMapper('other-tools-audience', 'other-tools')],
    },
  ],
  clients: [
    {
      clientId: 'agent',
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      secret: `${secretBase}-agent`,
      directAccessGrantsEnabled: true,
      standardFlowEnabled: false,
      serviceAccountsEnabled: false,
      fullScopeAllowed: false,
      defaultClientScopes: ['identity-claims'],
      optionalClientScopes: ['mcp:invoke', 'tools:read', 'other:read'],
      attributes: {
        'standard.token.exchange.enabled': 'true',
      },
    },
    {
      clientId: 'other-agent',
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      secret: `${secretBase}-other-agent`,
      directAccessGrantsEnabled: true,
      standardFlowEnabled: false,
      serviceAccountsEnabled: false,
      fullScopeAllowed: false,
      defaultClientScopes: ['identity-claims'],
      optionalClientScopes: ['mcp:invoke', 'tools:read'],
      attributes: {
        'standard.token.exchange.enabled': 'true',
      },
    },
    {
      clientId: 'mcphub',
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      secret: `${secretBase}-mcphub`,
      directAccessGrantsEnabled: false,
      standardFlowEnabled: false,
      serviceAccountsEnabled: false,
      fullScopeAllowed: false,
      defaultClientScopes: ['identity-claims'],
      optionalClientScopes: ['mcp:invoke', 'tools:read'],
      attributes: {
        'standard.token.exchange.enabled': 'true',
      },
    },
    {
      clientId: 'protected-tools',
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      secret: `${secretBase}-protected-tools`,
      directAccessGrantsEnabled: false,
      standardFlowEnabled: false,
      serviceAccountsEnabled: false,
      fullScopeAllowed: false,
      defaultClientScopes: [],
      optionalClientScopes: [],
    },
    {
      clientId: 'other-tools',
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      secret: `${secretBase}-other-tools`,
      directAccessGrantsEnabled: false,
      standardFlowEnabled: false,
      serviceAccountsEnabled: false,
      fullScopeAllowed: false,
      defaultClientScopes: [],
      optionalClientScopes: [],
    },
  ],
  users: [
    {
      username: 'alice',
      enabled: true,
      emailVerified: true,
      firstName: 'Alice',
      lastName: 'Tester',
      email: 'alice@example.test',
      credentials: [{ type: 'password', value: userPassword, temporary: false }],
    },
    {
      username: 'bob',
      enabled: true,
      emailVerified: true,
      firstName: 'Bob',
      lastName: 'Tester',
      email: 'bob@example.test',
      credentials: [{ type: 'password', value: userPassword, temporary: false }],
    },
  ],
};

writeFileSync(join(outDir, 'mcphub-test-realm.json'), JSON.stringify(realm, null, 2));
