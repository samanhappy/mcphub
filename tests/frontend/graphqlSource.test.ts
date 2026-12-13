import fs from 'fs';
import path from 'path';
import type { ServerFormData } from '../../frontend/src/types';
import {
  getAvailableServerFormTabs,
  getServerFormConfiguredTabs,
  validateServerForm,
} from '../../frontend/src/utils/serverFormUi';
import {
  getGraphQLSource,
  isGraphQLSourceReady,
  shouldAutoAnalyzeGraphQLSource,
} from '../../frontend/src/utils/graphqlSourceAnalysis';
import { buildServerPayload } from '../../frontend/src/utils/serverFormPayload';

const SCHEMA = 'type Query { customer(id: ID!): Customer }';

const createGraphQLForm = (overrides: Partial<ServerFormData> = {}): ServerFormData => ({
  name: 'gql-server',
  description: '',
  tags: [],
  url: '',
  command: '',
  arguments: '',
  args: [],
  type: 'graphql',
  env: [],
  headers: [],
  passthroughHeaders: '',
  visibility: 'private',
  sharedWithUsers: [],
  sharedWithUserGroups: [],
  options: { timeout: 60000, resetTimeoutOnProgress: true },
  oauth: { identityMode: 'shared', clientId: '', clientSecret: '' },
  keepAlive: { enabled: false, interval: 60000 },
  perSessionClient: false,
  credentialTemplate: [],
  startOnDemand: false,
  idleTimeoutMs: 300000,
  graphql: {
    endpoint: 'https://api.example.com/graphql',
    schemaInputMode: 'inline',
    schema: SCHEMA,
    schemaPath: '',
    root: '',
    operations: [{ inputMode: 'inline', document: 'query FindCustomer { customer(id: "1") }' }],
    securityType: 'none',
    passthroughHeaders: '',
  },
  ...overrides,
});

describe('graphql server form tabs', () => {
  it('omits the runtime tab for graphql servers', () => {
    expect(getAvailableServerFormTabs('graphql')).toEqual(['connection', 'auth', 'access']);
  });

  it('marks auth configured only for a non-none security type or passthrough headers', () => {
    expect(
      getServerFormConfiguredTabs({ formData: createGraphQLForm(), serverType: 'graphql' }),
    ).toEqual({ connection: false, auth: false, access: false, runtime: false });

    expect(
      getServerFormConfiguredTabs({
        formData: createGraphQLForm({
          graphql: { ...createGraphQLForm().graphql!, securityType: 'apiKey' },
        }),
        serverType: 'graphql',
      }).auth,
    ).toBe(true);

    expect(
      getServerFormConfiguredTabs({
        formData: createGraphQLForm({
          graphql: { ...createGraphQLForm().graphql!, passthroughHeaders: 'X-Trace-Id' },
        }),
        serverType: 'graphql',
      }).auth,
    ).toBe(true);
  });
});

describe('validateServerForm for graphql', () => {
  const validate = (formData: ServerFormData) =>
    validateServerForm({ formData, serverType: 'graphql' });

  it('accepts a complete inline configuration', () => {
    expect(validate(createGraphQLForm())).toBeNull();
  });

  it('requires an http(s) endpoint', () => {
    expect(validate(createGraphQLForm({ graphql: { ...createGraphQLForm().graphql!, endpoint: '' } }))).toEqual({
      tab: 'connection',
      messageKey: 'server.validationGraphQLEndpointRequired',
      focusId: 'graphql-endpoint',
    });
  });

  it('requires a schema document in inline mode', () => {
    expect(
      validate(createGraphQLForm({ graphql: { ...createGraphQLForm().graphql!, schema: '  ' } })),
    ).toEqual({
      tab: 'connection',
      messageKey: 'server.validationGraphQLSchemaRequired',
      focusId: 'graphql-schema',
    });
  });

  it('requires both root and schema path in path mode', () => {
    const base = createGraphQLForm().graphql!;
    expect(
      validate(
        createGraphQLForm({
          graphql: { ...base, schemaInputMode: 'path', schema: '', root: '', schemaPath: 's.graphql' },
        }),
      ),
    ).toEqual({
      tab: 'connection',
      messageKey: 'server.validationGraphQLRootRequired',
      focusId: 'graphql-root',
    });

    expect(
      validate(
        createGraphQLForm({
          graphql: { ...base, schemaInputMode: 'path', schema: '', root: '/srv/gql', schemaPath: '' },
        }),
      ),
    ).toEqual({
      tab: 'connection',
      messageKey: 'server.validationGraphQLSchemaPathRequired',
      focusId: 'graphql-schema-path',
    });
  });

  it('requires at least one operation and reports the offending index', () => {
    const base = createGraphQLForm().graphql!;
    expect(validate(createGraphQLForm({ graphql: { ...base, operations: [] } }))).toEqual({
      tab: 'connection',
      messageKey: 'server.validationGraphQLOperationsRequired',
      focusId: 'graphql-operations',
    });

    expect(
      validate(
        createGraphQLForm({
          graphql: {
            ...base,
            root: '/srv/gql',
            operations: [
              { inputMode: 'inline', document: 'query A { customer(id: "1") }' },
              { inputMode: 'path', path: '' },
            ],
          },
        }),
      ),
    ).toEqual({
      tab: 'connection',
      messageKey: 'server.validationGraphQLOperationPathRequired',
      focusId: 'graphql-operation-1',
    });
  });

  it('requires the root when an operation reads from a file in inline schema mode', () => {
    const base = createGraphQLForm().graphql!;
    expect(
      validate(
        createGraphQLForm({
          graphql: {
            ...base,
            root: '',
            operations: [{ inputMode: 'path', path: 'ops/find.graphql' }],
          },
        }),
      ),
    ).toEqual({
      tab: 'connection',
      messageKey: 'server.validationGraphQLRootRequired',
      focusId: 'graphql-root',
    });
  });

  it('skips runtime validations that do not apply to graphql', () => {
    expect(
      validate(createGraphQLForm({ options: { timeout: 1, resetTimeoutOnProgress: true } })),
    ).toBeNull();
  });
});

describe('getGraphQLSource', () => {
  it('keys the inline source with every operation so a change re-analyzes', () => {
    const base = createGraphQLForm().graphql!;
    const first = getGraphQLSource(createGraphQLForm());
    const second = getGraphQLSource(
      createGraphQLForm({
        graphql: {
          ...base,
          operations: [{ inputMode: 'inline', document: 'query Other { customer(id: "2") }' }],
        },
      }),
    );

    expect(first.mode).toBe('inline');
    expect(first.value).toBe(SCHEMA);
    expect(first.operationsReady).toBe(true);
    expect(first.key).not.toBe(second.key);
  });

  it('reads the path when the schema comes from a file', () => {
    const base = createGraphQLForm().graphql!;
    const source = getGraphQLSource(
      createGraphQLForm({
        graphql: { ...base, schemaInputMode: 'path', schema: '', schemaPath: ' schema.graphql ' },
      }),
    );

    expect(source).toMatchObject({ mode: 'path', value: 'schema.graphql' });
  });

  it('is not ready until every operation names its source', () => {
    const base = createGraphQLForm().graphql!;
    expect(
      isGraphQLSourceReady(
        getGraphQLSource(
          createGraphQLForm({
            graphql: { ...base, operations: [{ inputMode: 'inline', document: '  ' }] },
          }),
        ),
      ),
    ).toBe(false);
    expect(isGraphQLSourceReady(getGraphQLSource(createGraphQLForm()))).toBe(true);
  });

  it('needs the root before a file-backed operation is ready', () => {
    const base = createGraphQLForm().graphql!;
    const operations = [{ inputMode: 'path' as const, path: 'ops/find.graphql' }];
    const withoutRoot = getGraphQLSource(
      createGraphQLForm({ graphql: { ...base, root: '', operations } }),
    );
    const withRoot = getGraphQLSource(
      createGraphQLForm({ graphql: { ...base, root: '/srv/gql', operations } }),
    );

    expect(isGraphQLSourceReady(withoutRoot)).toBe(false);
    expect(isGraphQLSourceReady(withRoot)).toBe(true);
    expect(withoutRoot.key).not.toBe(withRoot.key);
  });
});

describe('shouldAutoAnalyzeGraphQLSource', () => {
  const source = getGraphQLSource(createGraphQLForm());

  it('analyzes a ready create form over http(s) that has not been analyzed yet', () => {
    expect(
      shouldAutoAnalyzeGraphQLSource({
        isEdit: false,
        serverType: 'graphql',
        endpoint: 'https://api.example.com/graphql',
        source,
        analyzedSourceKey: null,
      }),
    ).toBe(true);
  });

  it('does not re-analyze the same source, an edit form, or a non-http endpoint', () => {
    expect(
      shouldAutoAnalyzeGraphQLSource({
        isEdit: false,
        serverType: 'graphql',
        endpoint: 'https://api.example.com/graphql',
        source,
        analyzedSourceKey: source.key,
      }),
    ).toBe(false);
    expect(
      shouldAutoAnalyzeGraphQLSource({
        isEdit: true,
        serverType: 'graphql',
        endpoint: 'https://api.example.com/graphql',
        source,
        analyzedSourceKey: null,
      }),
    ).toBe(false);
    expect(
      shouldAutoAnalyzeGraphQLSource({
        isEdit: false,
        serverType: 'graphql',
        endpoint: 'not a url',
        source,
        analyzedSourceKey: null,
      }),
    ).toBe(false);
  });
});

describe('buildServerPayload for graphql', () => {
  it('emits exactly one source per operation and omits an unset security block', () => {
    const base = createGraphQLForm().graphql!;
    const { config } = buildServerPayload({
      formData: createGraphQLForm({
        graphql: {
          ...base,
          operations: [
            { inputMode: 'inline', document: ' query A { customer(id: "1") } ', path: 'ignored' },
            { inputMode: 'path', path: ' ops/b.graphql ', document: 'ignored' },
          ],
        },
      }),
      serverType: 'graphql',
      envVars: [],
      headerVars: [],
    });

    expect(config.url).toBe('https://api.example.com/graphql');
    expect(config.graphql).toEqual({
      passthroughHeaders: [],
      schema: SCHEMA,
      operations: [{ document: 'query A { customer(id: "1") }' }, { path: 'ops/b.graphql' }],
    });
  });

  it('emits root and schemaPath instead of schema in path mode', () => {
    const base = createGraphQLForm().graphql!;
    const { config } = buildServerPayload({
      formData: createGraphQLForm({
        graphql: {
          ...base,
          schemaInputMode: 'path',
          schema: SCHEMA,
          schemaPath: ' schema.graphql ',
          root: ' /srv/gql ',
        },
      }),
      serverType: 'graphql',
      envVars: [],
      headerVars: [],
    });

    expect(config.graphql?.schema).toBeUndefined();
    expect(config.graphql?.schemaPath).toBe('schema.graphql');
    expect(config.graphql?.root).toBe('/srv/gql');
  });

  it('emits the root for a file-backed operation beside an inline schema', () => {
    const base = createGraphQLForm().graphql!;
    const { config } = buildServerPayload({
      formData: createGraphQLForm({
        graphql: {
          ...base,
          root: ' /srv/gql ',
          operations: [{ inputMode: 'path', path: ' ops/find.graphql ' }],
        },
      }),
      serverType: 'graphql',
      envVars: [],
      headerVars: [],
    });

    expect(config.graphql?.schema).toBe(SCHEMA);
    expect(config.graphql?.root).toBe('/srv/gql');
    expect(config.graphql?.operations).toEqual([{ path: 'ops/find.graphql' }]);
  });

  it('emits the configured security block', () => {
    const base = createGraphQLForm().graphql!;
    const { config } = buildServerPayload({
      formData: createGraphQLForm({
        graphql: {
          ...base,
          securityType: 'apiKey',
          apiKeyName: 'X-Api-Key',
          apiKeyIn: 'header',
          apiKeyValue: 'secret',
        },
      }),
      serverType: 'graphql',
      envVars: [],
      headerVars: [],
    });

    expect(config.graphql?.security).toEqual({
      type: 'apiKey',
      apiKey: { name: 'X-Api-Key', in: 'header', value: 'secret' },
    });
  });

  it('preserves OAuth2 token expiresAt when editing a GraphQL server and drops it when token is cleared', () => {
    const expiresAt = 1_800_000_000_000;
    const { config: preserved } = buildServerPayload({
      formData: createGraphQLForm({
        graphql: {
          ...createGraphQLForm().graphql!,
          securityType: 'oauth2',
          oauth2TokenUrl: 'https://auth.example.com/oauth/token',
          oauth2ClientId: 'client-1',
          oauth2ClientSecret: 'secret-1',
          oauth2Token: 'cached-token',
          oauth2ExpiresAt: expiresAt,
        },
      }),
      serverType: 'graphql',
      envVars: [],
      headerVars: [],
    });

    expect(preserved.graphql?.security).toEqual({
      type: 'oauth2',
      oauth2: {
        tokenUrl: 'https://auth.example.com/oauth/token',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        token: 'cached-token',
        expiresAt,
      },
    });

    const { config: cleared } = buildServerPayload({
      formData: createGraphQLForm({
        graphql: {
          ...createGraphQLForm().graphql!,
          securityType: 'oauth2',
          oauth2TokenUrl: 'https://auth.example.com/oauth/token',
          oauth2ClientId: 'client-1',
          oauth2ClientSecret: 'secret-1',
          oauth2Token: '',
          oauth2ExpiresAt: expiresAt,
        },
      }),
      serverType: 'graphql',
      envVars: [],
      headerVars: [],
    });

    expect(cleared.graphql?.security).toEqual({
      type: 'oauth2',
      oauth2: {
        tokenUrl: 'https://auth.example.com/oauth/token',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
  });
});

describe('graphql locale strings', () => {
  const GRAPHQL_KEYS = [
    'endpoint',
    'inputMode',
    'inputModeInline',
    'inputModePath',
    'root',
    'rootHelp',
    'schema',
    'schemaHelp',
    'schemaPath',
    'operations',
    'operationsHelp',
    'addOperation',
    'removeOperation',
    'operationLabel',
    'operationDocument',
    'operationPath',
    'operationDescription',
    'operationDescriptionPlaceholder',
    'localFilesRequireAdmin',
    'security',
    'statsMeasuring',
    'statsSummary',
    'statsWarning',
    'statsUnavailable',
  ];

  const SERVER_KEYS = [
    'typeGraphql',
    'typeGraphqlHint',
    'validationGraphQLEndpointRequired',
    'validationGraphQLRootRequired',
    'validationGraphQLSchemaPathRequired',
    'validationGraphQLSchemaRequired',
    'validationGraphQLOperationsRequired',
    'validationGraphQLOperationRequired',
    'validationGraphQLOperationPathRequired',
  ];

  it('provides every graphql label in each supported locale', () => {
    for (const locale of ['en', 'es', 'fr', 'tr', 'vi', 'zh']) {
      const translations = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), 'locales', `${locale}.json`), 'utf8'),
      );

      for (const key of GRAPHQL_KEYS) {
        expect(translations.server.graphql[key]).toBeTruthy();
      }
      for (const key of SERVER_KEYS) {
        expect(translations.server[key]).toBeTruthy();
      }
      expect(translations.server.validationGraphQLOperationRequired).toContain('{{index}}');
      expect(translations.server.validationGraphQLOperationPathRequired).toContain('{{index}}');
    }
  });
});
