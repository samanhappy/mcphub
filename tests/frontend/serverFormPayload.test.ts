import {
  applyStoredMetadataDocumentMarker,
  normalizeServerConfigForPersistence,
} from '../../src/utils/serverConfigPersistence.js';
import type { ServerFormData } from '../../frontend/src/types';
import { buildServerPayload } from '../../frontend/src/utils/serverFormPayload';

describe('buildServerPayload', () => {
  it('preserves a shared grant issuer on edit through trusted stored state alone', () => {
    const oauth = {
      clientId: 'client', accessToken: 'access', refreshToken: 'refresh',
      tokenIssuer: 'https://issuer.example',
    };
    const stored = { type: 'streamable-http' as const, url: 'https://example.com/mcp', oauth };
    const { config } = buildServerPayload({
      formData: {
        name: 'remote', url: stored.url, command: '', arguments: '', env: [], headers: [],
        description: 'updated', oauth: { ...oauth, identityMode: 'shared', scopes: '' },
      },
      serverType: stored.type, envVars: [], headerVars: [],
    });
    expect(config.oauth).not.toHaveProperty('tokenIssuer');
    const input = { ...config, oauth: { ...config.oauth, tokenIssuer: 'https://untrusted.example' } };
    const normalized = normalizeServerConfigForPersistence(input);
    expect(normalized.oauth).not.toHaveProperty('tokenIssuer');
    expect(applyStoredMetadataDocumentMarker(normalized, stored).oauth?.tokenIssuer)
      .toBe(oauth.tokenIssuer);
    for (const change of [{ refreshToken: 'new' }, { accessToken: 'new' }, { clientId: 'new' }]) {
      const edited = { ...input, oauth: { ...input.oauth, ...change } };
      expect(applyStoredMetadataDocumentMarker(edited, stored).oauth).not.toHaveProperty('tokenIssuer');
    }
    expect(applyStoredMetadataDocumentMarker({ ...input, url: 'https://new.example' }, stored).oauth)
      .not.toHaveProperty('tokenIssuer');
  });

  it('sends keep, replace and remove metadata without echoing saved values', () => {
    const { config } = buildServerPayload({
      formData: {
        name: 'remote', url: 'https://example.com/mcp', command: '', arguments: '',
        env: [], headers: [],
      },
      serverType: 'streamable-http',
      envVars: [{ key: 'SECRET', value: '', retain: true }],
      headerVars: [
        { key: 'Accept', value: 'application/json', visible: true, retain: true },
        { key: 'X-Empty', value: '' },
      ],
      originalKeys: { env: ['SECRET'], headers: ['Accept', 'X-Remove'] },
    });

    expect(config).toMatchObject({
      env: {},
      headers: { 'X-Empty': '' },
      visibleValues: { headers: ['Accept'] },
      retainValues: { env: ['SECRET'], headers: ['Accept'] },
      removeValues: { env: [], headers: ['X-Remove'] },
    });
    expect(config.headers).not.toHaveProperty('Accept');
  });

  it('preserves args credential targets and placeholders when editing stdio servers', () => {
    const credentialTemplate: ServerFormData['credentialTemplate'] = [
      { target: 'env', name: 'ENV_KEY' },
      { target: 'args', name: 'API_KEY' },
    ];
    const payload = buildServerPayload({
      formData: {
        name: 'cli',
        url: '',
        command: 'node',
        arguments: '',
        args: ['--key={{args.API_KEY}}'],
        env: [],
        headers: [],
        credentialTemplate,
      },
      serverType: 'stdio',
      envVars: [],
      headerVars: [],
    });
    expect(payload.config.credentialTemplate).toEqual(credentialTemplate);
    expect(payload.config.args).toEqual(['--key={{args.API_KEY}}']);
  });
  it('sends a header slot prefix and drops empty or inapplicable prefixes', () => {
    const payload = buildServerPayload({
      formData: {
        name: 'remote',
        url: 'https://example.com/mcp',
        command: '',
        arguments: '',
        env: [],
        headers: [],
        credentialTemplate: [
          { target: 'headers', name: 'Authorization', prefix: 'Bearer ' },
          { target: 'headers', name: 'X-Key', prefix: '' },
          { target: 'url', name: 'region', allowed: ['eu'], prefix: 'stale' },
        ],
      },
      serverType: 'streamable-http',
      envVars: [],
      headerVars: [],
    });
    expect(JSON.parse(JSON.stringify(payload.config.credentialTemplate))).toEqual([
      { target: 'headers', name: 'Authorization', prefix: 'Bearer ' },
      { target: 'headers', name: 'X-Key' },
      { target: 'url', name: 'region', allowed: ['eu'] },
    ]);
  });
  it('preserves stdio argument boundaries, empty values, and literal shell syntax', () => {
    const args = [
      '-c',
      'exec cli --api-key "$my_api_key"',
      '/path with spaces',
      '',
      '  padded  ',
      'a"b\\c',
    ];
    const payload = buildServerPayload({
      formData: {
        name: 'wrapped',
        url: '',
        command: 'sh',
        arguments: '',
        args,
        env: [],
        headers: [],
      },
      serverType: 'stdio',
      envVars: [],
      headerVars: [],
    });
    expect(payload.config.args).toEqual(args);
  });

  it('keeps empty headers and env payloads explicit for SSE servers', () => {
    const payload = buildServerPayload({
      formData: {
        name: 'remote-server',
        description: '',
        url: 'https://example.com/sse',
        command: '',
        arguments: '',
        args: [],
        env: [],
        headers: [],
        passthroughHeaders: '',
        options: {
          timeout: 60000,
          resetTimeoutOnProgress: false,
          maxTotalTimeout: undefined,
        },
        keepAlive: {
          enabled: false,
          interval: 60000,
        },
        oauth: {
          clientId: '',
          clientSecret: '',
          scopes: '',
          accessToken: '',
          refreshToken: '',
          authorizationEndpoint: '',
          tokenEndpoint: '',
          resource: '',
        },
        openapi: {
          inputMode: 'url',
          url: '',
          schema: '',
          version: '3.1.0',
          securityType: 'none',
          passthroughHeaders: '',
        },
      },
      serverType: 'sse',
      envVars: [],
      headerVars: [],
    });

    expect(payload.name).toBe('remote-server');
    expect(payload.config).toMatchObject({
      type: 'sse',
      url: 'https://example.com/sse',
      env: {},
      headers: {},
      passthroughHeaders: [],
      oauth: {},
      options: {
        resetTimeoutOnProgress: false,
      },
      enableKeepAlive: false,
      description: '',
    });
    expect(payload.config).toHaveProperty('keepAliveInterval', undefined);
  });

  it('keeps keep-alive disabled by default for remote server payloads', () => {
    const payload = buildServerPayload({
      formData: {
        name: 'remote-server',
        description: '',
        url: 'https://example.com/mcp',
        command: '',
        arguments: '',
        args: [],
        env: [],
        headers: [],
        passthroughHeaders: '',
        options: {},
        oauth: {},
        openapi: {
          inputMode: 'url',
          url: '',
          schema: '',
          version: '3.1.0',
          securityType: 'none',
          passthroughHeaders: '',
        },
      },
      serverType: 'streamable-http',
      envVars: [],
      headerVars: [],
    });

    expect(payload.config).toMatchObject({
      type: 'streamable-http',
      url: 'https://example.com/mcp',
      enableKeepAlive: false,
    });
    expect(payload.config).toHaveProperty('keepAliveInterval', undefined);
  });

  it('persists explicit user sharing only for group visibility', () => {
    const payload = buildServerPayload({
      formData: {
        name: 'shared-server',
        description: '',
        url: 'https://example.com/mcp',
        command: '',
        arguments: '',
        args: [],
        env: [],
        headers: [],
        visibility: 'group',
        sharedWithUsers: [' alice ', 'bob', 'alice', ''],
        options: {},
        oauth: {},
        openapi: {
          inputMode: 'url',
          url: '',
          schema: '',
          version: '3.1.0',
          securityType: 'none',
          passthroughHeaders: '',
        },
      },
      serverType: 'streamable-http',
      envVars: [],
      headerVars: [],
    });

    expect(payload.config).toMatchObject({
      visibility: 'group',
      sharedWithUsers: ['alice', 'bob'],
    });
  });

  it('clears remote-only fields when switching to stdio', () => {
    const payload = buildServerPayload({
      formData: {
        name: '  stdio-server  ',
        credentialTemplate: [{ target: 'env', name: 'PERSONAL_KEY' }],
        idleTimeoutMs: 12000,
        description: 'local command server',
        url: 'https://example.com/previous-sse',
        command: 'npx',
        arguments: '-y demo-server',
        args: ['-y', 'demo-server'],
        env: [],
        headers: [],
        passthroughHeaders: 'Authorization',
        options: {
          timeout: 60000,
          resetTimeoutOnProgress: false,
          maxTotalTimeout: undefined,
        },
        keepAlive: {
          enabled: true,
          interval: 15000,
        },
        oauth: {
          clientId: 'client-id',
          clientSecret: 'secret',
          scopes: 'openid profile',
          accessToken: 'token',
          refreshToken: 'refresh',
          authorizationEndpoint: 'https://example.com/auth',
          tokenEndpoint: 'https://example.com/token',
          resource: 'https://example.com/mcp',
        },
        openapi: {
          inputMode: 'url',
          url: 'https://example.com/openapi.json',
          schema: '',
          version: '3.1.0',
          securityType: 'none',
          passthroughHeaders: 'Authorization',
        },
      },
      serverType: 'stdio',
      envVars: [],
      headerVars: [],
    });

    expect(payload.name).toBe('stdio-server');
    expect(payload.config.credentialTemplate).toEqual([{ target: 'env', name: 'PERSONAL_KEY' }]);
    expect(payload.config.idleTimeoutMs).toBe(12000);
    expect(payload.config).toMatchObject({
      type: 'stdio',
      description: 'local command server',
      command: 'npx',
      args: ['-y', 'demo-server'],
      env: {},
      options: {},
    });
    expect(payload.config).not.toHaveProperty('url');
    expect(payload.config).not.toHaveProperty('openapi');
    expect(payload.config).not.toHaveProperty('headers');
    expect(payload.config).not.toHaveProperty('passthroughHeaders');
    expect(payload.config).not.toHaveProperty('oauth');
  });

  // ── #F1 OAuth sub-field round-trip ────────────────────────────────────────
  // The form has no in-form editor for dynamicRegistration/revocationEndpoint/
  // redirectUri, so they must be carried through the edit/duplicate → submit
  // round-trip instead of being silently dropped.
  const dynamicRegistration = {
    enabled: true,
    issuer: 'https://auth.example.com',
    registrationEndpoint: 'https://auth.example.com/register',
    metadata: {
      client_name: 'MCPHub',
      client_uri: 'https://mcphub.example.com',
      logo_uri: 'https://mcphub.example.com/logo.png',
      scope: 'openid profile',
      redirect_uris: ['https://mcphub.example.com/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      contacts: ['admin@example.com'],
      software_id: 'mcphub',
      software_version: '1.0.0',
    },
    initialAccessToken: 'reg-token',
  };

  const buildSseForm = (oauth: ServerFormData['oauth']): ServerFormData => ({
    name: 'oauth-server',
    description: '',
    url: 'https://example.com/mcp',
    command: '',
    arguments: '',
    args: [],
    env: [],
    headers: [],
    passthroughHeaders: '',
    options: {
      timeout: 60000,
      resetTimeoutOnProgress: false,
      maxTotalTimeout: undefined,
    },
    keepAlive: {
      enabled: false,
      interval: 60000,
    },
    oauth,
    openapi: {
      inputMode: 'url',
      url: '',
      schema: '',
      version: '3.1.0',
      securityType: 'none',
      passthroughHeaders: '',
    },
  });

  it.each(['shared', 'personal'] as const)(
    'saves %s OAuth authorization parameters',
    (identityMode) => {
      const authorizationParams = { access_type: 'offline', prompt: 'consent' };
      const build = (params: Record<string, string>) =>
        buildServerPayload({
          formData: buildSseForm({ identityMode, authorizationParams: params }),
          serverType: 'sse',
          envVars: [],
          headerVars: [],
        }).config.oauth;
      expect(build(authorizationParams)).toMatchObject({ identityMode, authorizationParams });
      expect(build({})).not.toHaveProperty('authorizationParams');
    },
  );

  it('uses personal OAuth for OpenAPI calls and keeps the specification auth separate', () => {
    const formData = buildSseForm({
      identityMode: 'personal',
      clientId: 'api-client',
      clientSecret: 'api-secret',
      authorizationEndpoint: 'https://login.example.com/authorize',
      tokenEndpoint: 'https://login.example.com/token',
      scopes: 'read offline_access',
    });
    formData.openapi = {
      ...formData.openapi!,
      url: 'https://api.example.com/openapi.json',
      securityType: 'oauth2',
      oauth2Token: 'old-shared-token',
      specSecurityType: 'apiKey',
      specApiKeyName: 'X-Spec-Key',
      specApiKeyValue: 'spec-only',
    };
    const build = () => buildServerPayload({ formData, serverType: 'openapi', envVars: [], headerVars: [] });
    expect(build().config).toMatchObject({
      oauth: {
        ...formData.oauth,
        scopes: ['read', 'offline_access'],
      },
      openapi: { specSecurity: { type: 'apiKey', apiKey: { value: 'spec-only' } } },
    });
    expect(build().config.openapi?.security).toBeUndefined();

    formData.oauth!.identityMode = 'shared';
    expect(build().config.oauth).toBeUndefined();
    expect(build().config.openapi?.security?.oauth2?.token).toBe('old-shared-token');
  });

  it('preserves a full dynamicRegistration sub-object verbatim (deep equal)', () => {
    const payload = buildServerPayload({
      formData: buildSseForm({
        clientId: 'static-client',
        clientSecret: 'secret',
        scopes: 'openid',
        accessToken: 'tok',
        refreshToken: 'refresh',
        authorizationEndpoint: 'https://example.com/auth',
        tokenEndpoint: 'https://example.com/token',
        resource: 'https://example.com/mcp',
        dynamicRegistration,
      }),
      serverType: 'sse',
      envVars: [],
      headerVars: [],
    });

    expect(payload.config.oauth?.dynamicRegistration).toEqual(dynamicRegistration);
    expect(payload.config.oauth?.dynamicRegistration).toBe(dynamicRegistration);
    // Static OAuth fields are still normalized/emitted as before.
    expect(payload.config.oauth).toMatchObject({
      clientId: 'static-client',
      clientSecret: 'secret',
      scopes: ['openid'],
      accessToken: 'tok',
      refreshToken: 'refresh',
      authorizationEndpoint: 'https://example.com/auth',
      tokenEndpoint: 'https://example.com/token',
      resource: 'https://example.com/mcp',
    });
  });

  it('does not emit a dynamicRegistration key when the source lacks it', () => {
    const payload = buildServerPayload({
      formData: buildSseForm({
        clientId: 'static-client',
        clientSecret: 'secret',
        scopes: 'openid',
        accessToken: 'tok',
        refreshToken: 'refresh',
        authorizationEndpoint: 'https://example.com/auth',
        tokenEndpoint: 'https://example.com/token',
        resource: 'https://example.com/mcp',
      }),
      serverType: 'sse',
      envVars: [],
      headerVars: [],
    });

    expect(payload.config.oauth).not.toHaveProperty('dynamicRegistration');
    expect(payload.config.oauth).toMatchObject({
      clientId: 'static-client',
      clientSecret: 'secret',
      scopes: ['openid'],
      accessToken: 'tok',
      refreshToken: 'refresh',
    });
  });

  it('keeps static OAuth field behavior unchanged when no carry fields are present', () => {
    // Regression protection: an oauth object with only static fields must not
    // gain a dynamicRegistration/revocationEndpoint key, and an entirely empty
    // oauth must still produce `oauth: {}`.
    const payload = buildServerPayload({
      formData: buildSseForm({
        clientId: 'c',
        clientSecret: 's',
        scopes: 'a b',
      }),
      serverType: 'sse',
      envVars: [],
      headerVars: [],
    });

    expect(payload.config.oauth).toEqual({
      clientId: 'c',
      clientSecret: 's',
      scopes: ['a', 'b'],
    });
    expect(payload.config.oauth).not.toHaveProperty('dynamicRegistration');
    expect(payload.config.oauth).not.toHaveProperty('revocationEndpoint');
  });

  it('round-trips explicit authorization server metadata through a form save', () => {
    const authorizationServerMetadata = {
      issuer: 'https://as.example.com',
      authorization_endpoint: 'https://as.example.com/authorize',
      token_endpoint: 'https://as.example.com/token',
      response_types_supported: ['code'],
    };
    const payload = buildServerPayload({
      formData: buildSseForm({ authorizationServerMetadata,
        authorizationRelay: { allowedRedirectOrigins: ['https://login.example.com'] } }),
      serverType: 'sse',
      envVars: [],
      headerVars: [],
    });
    expect(payload.config.oauth?.authorizationServerMetadata).toEqual(authorizationServerMetadata);
    expect(payload.config.oauth?.authorizationRelay).toEqual({ allowedRedirectOrigins: ['https://login.example.com'] });
  });

  it('preserves revocationEndpoint, redirectUri and dynamicRegistration together (deep equal)', () => {
    const payload = buildServerPayload({
      formData: buildSseForm({
        clientId: 'static-client',
        scopes: 'openid',
        revocationEndpoint: 'https://auth.example.com/revoke',
        redirectUri: 'https://mcphub.example.com/oauth/callback',
        dynamicRegistration,
      }),
      serverType: 'sse',
      envVars: [],
      headerVars: [],
    });

    expect(payload.config.oauth?.dynamicRegistration).toEqual(dynamicRegistration);
    expect(payload.config.oauth?.revocationEndpoint).toEqual('https://auth.example.com/revoke');
    expect(payload.config.oauth?.redirectUri).toEqual('https://mcphub.example.com/oauth/callback');
    // Static OAuth fields keep their existing normalization alongside the
    // carry-over fields.
    expect(payload.config.oauth).toMatchObject({
      clientId: 'static-client',
      scopes: ['openid'],
    });
  });

  it('does not emit revocationEndpoint, redirectUri or dynamicRegistration keys when absent', () => {
    const payload = buildServerPayload({
      formData: buildSseForm({
        clientId: 'static-client',
        scopes: 'openid',
      }),
      serverType: 'sse',
      envVars: [],
      headerVars: [],
    });

    expect(payload.config.oauth).toBeDefined();
    expect(payload.config.oauth).not.toHaveProperty('dynamicRegistration');
    expect(payload.config.oauth).not.toHaveProperty('revocationEndpoint');
    expect(payload.config.oauth).not.toHaveProperty('redirectUri');
    expect(Object.keys(payload.config.oauth ?? {})).toEqual(['clientId', 'scopes']);
  });
});

describe('stdio buffer form payload', () => {
  const payload = (maxBufferSize?: number) =>
    buildServerPayload({
      formData: {
        name: 'big',
        command: 'node',
        url: '',
        arguments: '',
        args: [],
        env: [],
        headers: [],
        options: { maxBufferSize },
      },
      serverType: 'stdio',
      envVars: [],
      headerVars: [],
    });
  it('preserves an explicit limit and omits an unset limit', () => {
    expect(payload(268435456).config.options).toEqual({ maxBufferSize: 268435456 });
    expect(payload().config.options).toEqual({});
  });
  it.each([0, -1, 1.5, NaN, Infinity])('rejects invalid limits %s', (size) => {
    expect(() => payload(size)).toThrow('positive safe integer');
  });
});

it.each([undefined, false, true])('round-trips HTTP OAuth exception=%s from the form', (value) => {
  const payload = buildServerPayload({
    formData: {
      name: 'gitlab',
      url: 'http://gitlab.example/mcp',
      command: '',
      arguments: '',
      env: [],
      headers: [],
      oauth: { allowInsecureTokenEndpoint: value },
    },
    serverType: 'streamable-http',
    envVars: [],
    headerVars: [],
  });
  expect(payload.config.oauth?.allowInsecureTokenEndpoint).toBe(value);
});

it('emits oauth.enabled=false and omits other OAuth fields when OAuth is disabled (#1971)', () => {
  const disabledPayload = buildServerPayload({
    formData: {
      name: 'tdarr',
      url: 'http://tdarr.example.com:8265/api/v2/mcp',
      command: '',
      arguments: '',
      env: [],
      headers: [],
      oauth: { enabled: false, identityMode: 'shared', clientId: 'stale' },
    },
    serverType: 'streamable-http',
    envVars: [],
    headerVars: [{ key: 'x-api-key', value: 'secret' }],
  });
  expect(disabledPayload.config.oauth).toEqual({ enabled: false });

  const defaultPayload = buildServerPayload({
    formData: {
      name: 'notion',
      url: 'https://mcp.notion.com/mcp',
      command: '',
      arguments: '',
      env: [],
      headers: [],
      oauth: { identityMode: 'shared' },
    },
    serverType: 'streamable-http',
    envVars: [],
    headerVars: [],
  });
  expect(defaultPayload.config.oauth?.enabled).toBeUndefined();

  const openApiPayload = buildServerPayload({
    formData: {
      name: 'petstore',
      url: '',
      command: '',
      arguments: '',
      env: [],
      headers: [],
      openapi: { url: 'https://api.example.com/openapi.json', version: '3.1.0' },
      oauth: { enabled: false, identityMode: 'personal', clientId: 'openapi-client' },
    },
    serverType: 'openapi',
    envVars: [],
    headerVars: [],
  });
  expect(openApiPayload.config.oauth).toMatchObject({
    identityMode: 'personal',
    clientId: 'openapi-client',
  });
  expect(openApiPayload.config.oauth?.enabled).toBeUndefined();
});

test('preserves personal OAuth mode in an HTTP server form payload', () => {
  const result = buildServerPayload({
    formData: { name: 'gitlab', url: 'https://gitlab.example/mcp', command: '', arguments: '', args: [], env: [], headers: [], oauth: { identityMode: 'personal', clientId: 'client', scopes: 'mcp' } },
    serverType: 'streamable-http', envVars: [], headerVars: [],
  });
  expect(result.config.oauth).toMatchObject({ identityMode: 'personal', clientId: 'client', scopes: ['mcp'] });
});

test('switching a shared OAuth server to personal mode removes shared tokens from the form payload', () => {
  const result = buildServerPayload({ formData: { name: 'gitlab', url: 'https://gitlab.example/mcp', command: '', arguments: '', args: [], env: [], headers: [], oauth: { identityMode: 'personal', accessToken: 'old-shared', refreshToken: 'old-refresh' } }, serverType: 'streamable-http', envVars: [], headerVars: [] });
  expect(result.config.oauth).toEqual({ identityMode: 'personal' });
});

it('preserves explicit Skills settings only for Streamable HTTP', () => {
  const input = {
    formData: {
      name: 'remote',
      url: 'https://example.org/mcp',
      command: '',
      arguments: '',
      env: [],
      headers: [],
      proxySkills: true,
    },
    envVars: [],
    headerVars: [],
  };
  expect(buildServerPayload({ ...input, serverType: 'streamable-http' }).config.proxySkills).toBe(
    true,
  );
  expect(buildServerPayload({ ...input, serverType: 'stdio' }).config.proxySkills).toBeUndefined();
  input.formData.proxySkills = false;
  expect(buildServerPayload({ ...input, serverType: 'streamable-http' }).config.proxySkills).toBe(
    false,
  );
  const formData = { ...input.formData, proxySkills: undefined };
  expect(
    buildServerPayload({ ...input, formData, serverType: 'streamable-http' }).config.proxySkills,
  ).toBeUndefined();
});

describe('upstream protocol config in dashboard payloads', () => {
  it.each(['auto', 'legacy'] as const)(
    'preserves %s when editing or duplicating HTTP and STDIO servers',
    (mode) => {
      const input = {
        formData: {
          name: 'remote',
          url: 'https://example.com/mcp',
          command: '',
          arguments: '',
          env: [],
          headers: [],
          protocolNegotiation: mode,
        },
        envVars: [],
        headerVars: [],
      };
      expect(
        buildServerPayload({ ...input, serverType: 'streamable-http' }).config.protocolNegotiation,
      ).toBe(mode);
      expect(
        buildServerPayload({ ...input, serverType: 'stdio' }).config.protocolNegotiation,
      ).toBe(mode);
    },
  );
});


it('preserves normalized user-group sharing in server saves', () => {
  const payload = buildServerPayload({
    formData: {
      name: 'shared',
      url: '',
      command: 'node',
      arguments: '',
      env: [],
      headers: [],
      visibility: 'group',
      sharedWithUserGroups: [' readers ', 'readers'],
    } as ServerFormData,
    serverType: 'stdio',
    envVars: [],
    headerVars: [],
  });
  expect(payload.config).toMatchObject({ sharedWithUserGroups: ['readers'] });
});

test('preserves shared OAuth expiry when saving the form', () => {
  const payload = buildServerPayload({
    formData: {
      name: 'remote', url: 'https://example.com/mcp', command: '', arguments: '',
      env: [], headers: [], oauth: { accessToken: 'opaque', accessTokenExpiresAt: 12345 },
    },
    serverType: 'streamable-http',
    envVars: [],
    headerVars: [],
  });
  expect(payload.config.oauth?.accessTokenExpiresAt).toBe(12345);
});

test('round-trips stored tools and staging so an edit cannot silently drop them (#1056 R53)', () => {
  const tools = {
    upload: {
      enabled: true,
      description: 'Upload',
      hiddenParams: ['note'],
      fileStaging: { enabled: true, inputParams: ['localPath'] },
    },
    download: { enabled: false, fileStaging: { enabled: false, outputParams: ['dest'] } },
  };
  const staging = { shared: true, adapter: 'ssh' as const };
  const payload = buildServerPayload({
    formData: {
      name: 'sftp',
      url: '',
      command: 'npx',
      arguments: '',
      env: [],
      headers: [],
      tools,
      staging,
    },
    serverType: 'stdio',
    envVars: [],
    headerVars: [],
  });

  expect(payload.config.tools).toEqual(tools);
  expect(payload.config.staging).toEqual(staging);
});

test('omits staging when serverType is not stdio', () => {
  const payload = buildServerPayload({
    formData: {
      name: 'remote-http',
      url: 'https://example.com/mcp',
      command: '',
      arguments: '',
      env: [],
      headers: [],
      staging: { adapter: 'ssh', shared: true },
    },
    serverType: 'streamable-http',
    envVars: [],
    headerVars: [],
  });

  expect(payload.config.staging).toBeUndefined();
});

describe('buildServerPayload metadata links (#1495)', () => {
  const formData = {
    name: 'mongo',
    url: '',
    command: 'npx',
    arguments: '',
    args: ['-y', 'mongo-mcp'],
    env: [],
    headers: [],
  } as ServerFormData;

  it('sends trimmed repository and documentation links', () => {
    const payload = buildServerPayload({
      formData: {
        ...formData,
        repositoryUrl: '  https://github.com/owner/repo  ',
        documentationUrl: 'https://docs.example.com',
      },
      serverType: 'stdio',
      envVars: [],
      headerVars: [],
    });

    expect(payload.config.repositoryUrl).toBe('https://github.com/owner/repo');
    expect(payload.config.documentationUrl).toBe('https://docs.example.com');
  });

  it('clears links that were removed in the form', () => {
    const payload = buildServerPayload({
      formData: { ...formData, repositoryUrl: '', documentationUrl: '   ' },
      serverType: 'stdio',
      envVars: [],
      headerVars: [],
    });

    expect(payload.config.repositoryUrl).toBeUndefined();
    expect(payload.config.documentationUrl).toBeUndefined();
  });
});

describe('buildServerPayload tags (#1506)', () => {
  it('sends normalized tags and an empty list when tags were cleared', () => {
    const formData = {
      name: 'mongo',
      url: '',
      command: 'npx',
      arguments: '',
      args: ['-y', 'mongodb-mcp-server'],
      env: [],
      headers: [],
    };

    const tagged = buildServerPayload({
      formData: { ...formData, tags: [' db ', 'DB', 'test'] },
      serverType: 'stdio',
      envVars: [],
      headerVars: [],
    });
    const cleared = buildServerPayload({
      formData: { ...formData, tags: [] },
      serverType: 'stdio',
      envVars: [],
      headerVars: [],
    });

    expect(tagged.config.tags).toEqual(['db', 'test']);
    expect(cleared.config.tags).toEqual([]);
  });
});

describe('buildServerPayload group grants', () => {
  it('sends an explicit boolean so the opt-in can be turned off', () => {
    const base = {
      name: 'remote',
      url: 'https://example.com/mcp',
      command: '',
      arguments: '',
      env: [],
      headers: [],
    };
    expect(
      buildServerPayload({
        formData: { ...base, allowGroupGrants: true },
        serverType: 'streamable-http',
        envVars: [],
        headerVars: [],
      }).config.allowGroupGrants,
    ).toBe(true);
    expect(
      buildServerPayload({
        formData: { ...base, allowGroupGrants: false },
        serverType: 'streamable-http',
        envVars: [],
        headerVars: [],
      }).config.allowGroupGrants,
    ).toBe(false);
  });
});
