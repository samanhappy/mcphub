const mockGet = jest.fn();
const mockUpdate = jest.fn();

jest.mock('../../src/dao/DaoFactory.js', () => ({
  getSystemConfigDao: jest.fn(() => ({ get: mockGet, update: mockUpdate })),
}));

import {
  getSmartRoutingConfig,
  persistedEmbeddingModel,
  parseFullSchemaTopN,
  parseSimilarityThreshold,
  parseToolDefinitionFields,
} from '../../src/utils/smartRouting.js';
import { normalizeEmbeddingProvider } from '../../src/utils/embeddingProvider.js';

// List of every smart-routing-related env var this suite manipulates. We delete
// them all in beforeEach so global setup (tests/setup.ts sets DB_URL, etc.) does
// not leak into the 3-layer resolution being tested.
const SMART_ROUTING_ENV_VARS = [
  'SMART_ROUTING_ENABLED',
  'ENABLE_SMART_ROUTING',
  'DB_URL',
  'SMART_ROUTING_BASE_PACING_DELAY_MS',
  'SMART_ROUTING_EMBEDDING_PROVIDER',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'SMART_ROUTING_EMBEDDING_ENCODING_FORMAT',
  'EMBEDDING_DIMENSIONS',
  'EMBEDDING_DIMENSIONS_API_PASSTHROUGH',
  'OPENAI_API_BASE_URL',
  'OPENAI_API_KEY',
  'EMBEDDING_MODEL',
  'OPENAI_API_EMBEDDING_MODEL',
  'AZURE_OPENAI_ENDPOINT',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_API_VERSION',
  'AZURE_OPENAI_EMBEDDING_DEPLOYMENT',
  'AZURE_OPENAI_EMBEDDING_MODEL',
  'SMART_ROUTING_PROGRESSIVE_DISCLOSURE',
  'SMART_ROUTING_HYBRID_SEARCH_ENABLED',
  'SMART_ROUTING_SERVER_DESCRIPTION_MODE',
  'SMART_ROUTING_EMBEDDING_QUERY_PREFIX',
  'SMART_ROUTING_EMBEDDING_DOCUMENT_PREFIX',
  'SMART_ROUTING_SIMILARITY_THRESHOLD',
  'SMART_ROUTING_FULL_SCHEMA_TOP_N',
  'SMART_ROUTING_TOOL_DEFINITION_FIELDS',
  'EMBEDDING_MAX_TOKENS',
  'SMART_ROUTING_CODE_MODE_MAX_TOOL_CALLS',
  'SMART_ROUTING_CODE_MODE_MAX_SEARCH_CALLS',
];

describe('smartRouting config resolution', () => {
  it.each([
    ['google_gemini', 'google_gemini'],
    [' AZURE ', 'azure_openai'],
    ['azure_openai', 'azure_openai'],
    ['unexpected', 'openai'],
    [undefined, 'openai'],
  ])('normalizes provider %s to %s', (input, expected) => {
    expect(normalizeEmbeddingProvider(input)).toBe(expected);
  });
  it('resolves Google Cloud settings and their embedding index identity', async () => {
    process.env.SMART_ROUTING_EMBEDDING_PROVIDER = 'google_gemini';
    process.env.GOOGLE_CLOUD_PROJECT = 'project-123';
    process.env.GOOGLE_CLOUD_LOCATION = 'us-central1';
    const config = await getSmartRoutingConfig();
    expect(config.embeddingProvider).toBe('google_gemini');
    expect(config.googleCloudProject).toBe('project-123');
    expect(config.googleCloudLocation).toBe('us-central1');
    expect(persistedEmbeddingModel(config)).toBe(
      'google_gemini:project-123:us-central1:text-embedding-3-small:default',
    );
  });

  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    // Robust env isolation: clone then strip every var this suite touches so the
    // global tests/setup.ts values (DB_URL='sqlite::memory:') do not interfere.
    process.env = { ...originalEnv };
    for (const key of SMART_ROUTING_ENV_VARS) {
      delete process.env[key];
    }
    // Default: empty settings so defaults / env are exercised.
    mockGet.mockResolvedValue({ smartRouting: {} });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  // parseBooleanEnvVar is private; exercised indirectly through `enabled`
  // (env: SMART_ROUTING_ENABLED / ENABLE_SMART_ROUTING) and `progressiveDisclosure`
  // (env: SMART_ROUTING_PROGRESSIVE_DISCLOSURE / settings passthrough).
  describe('parseBooleanEnvVar (via enabled / progressiveDisclosure)', () => {
    it.each(['true', '1', 'yes', 'on', 'TRUE', 'True', 'YES'])(
      'treats %s as truthy',
      async (value) => {
        process.env.SMART_ROUTING_ENABLED = value;
        const config = await getSmartRoutingConfig();
        expect(config.enabled).toBe(true);
      },
    );

    it('accepts the legacy ENABLE_SMART_ROUTING alias', async () => {
      process.env.ENABLE_SMART_ROUTING = 'true';
      const config = await getSmartRoutingConfig();
      expect(config.enabled).toBe(true);
    });

    it('prefers SMART_ROUTING_ENABLED over the legacy alias', async () => {
      process.env.SMART_ROUTING_ENABLED = 'false';
      process.env.ENABLE_SMART_ROUTING = 'true';
      const config = await getSmartRoutingConfig();
      expect(config.enabled).toBe(false);
    });

    it.each(['false', '0', 'no', 'off'])('treats %s as falsy', async (value) => {
      process.env.SMART_ROUTING_ENABLED = value;
      const config = await getSmartRoutingConfig();
      expect(config.enabled).toBe(false);
    });

    it("treats empty-string env '' as not set → falls to settings/default (false)", async () => {
      process.env.SMART_ROUTING_ENABLED = '';
      const config = await getSmartRoutingConfig();
      expect(config.enabled).toBe(false);
    });

    it.each(['maybe', '2'])('treats unrecognized %s as false', async (value) => {
      process.env.SMART_ROUTING_ENABLED = value;
      const config = await getSmartRoutingConfig();
      expect(config.enabled).toBe(false);
    });

    it('passes through a direct boolean from settings (enabled = true)', async () => {
      mockGet.mockResolvedValue({ smartRouting: { enabled: true } });
      const config = await getSmartRoutingConfig();
      expect(config.enabled).toBe(true);
    });

    it('passes through a direct boolean from settings (progressiveDisclosure = true)', async () => {
      mockGet.mockResolvedValue({ smartRouting: { progressiveDisclosure: true } });
      const config = await getSmartRoutingConfig();
      expect(config.progressiveDisclosure).toBe(true);
    });

    it('loads hybrid search from settings and reports an overriding environment variable', async () => {
      mockGet.mockResolvedValue({ smartRouting: { hybridSearchEnabled: true } });
      expect((await getSmartRoutingConfig()).hybridSearchEnabled).toBe(true);
      process.env.SMART_ROUTING_HYBRID_SEARCH_ENABLED = 'false';
      const config = await getSmartRoutingConfig();
      expect(config.hybridSearchEnabled).toBe(false);
      expect(config.envOverriddenFields).toContainEqual({
        field: 'hybridSearchEnabled',
        envVar: 'SMART_ROUTING_HYBRID_SEARCH_ENABLED',
      });
    });

    it('reads progressiveDisclosure truthy from env', async () => {
      process.env.SMART_ROUTING_PROGRESSIVE_DISCLOSURE = 'yes';
      const config = await getSmartRoutingConfig();
      expect(config.progressiveDisclosure).toBe(true);
    });
  });

  describe('config value priority chain (env > settings > default)', () => {
    it('migrates legacy persisted provider fields to their neutral names', async () => {
      mockGet.mockResolvedValue({
        smartRouting: {
          openaiApiKey: 'sk-from-settings',
          openaiApiBaseUrl: 'https://provider.example/v1',
          openaiApiEmbeddingModel: 'provider-embedding',
          azureOpenaiApiKey: 'azure-key',
        },
      });

      const config = await getSmartRoutingConfig();

      expect(config).toMatchObject({
        llmProviderApiKey: 'sk-from-settings',
        llmProviderBaseUrl: 'https://provider.example/v1',
        embeddingModel: 'provider-embedding',
        azureOpenaiApiKey: 'azure-key',
      });
      expect(mockUpdate).toHaveBeenCalledWith({
        smartRouting: {
          llmProviderApiKey: 'sk-from-settings',
          llmProviderBaseUrl: 'https://provider.example/v1',
          embeddingModel: 'provider-embedding',
          azureOpenaiApiKey: 'azure-key',
        },
      });
    });

    it('keeps neutral values when a persisted config also has legacy fields', async () => {
      mockGet.mockResolvedValue({
        smartRouting: {
          llmProviderApiKey: 'new-key',
          llmProviderBaseUrl: 'https://new.example/v1',
          embeddingModel: 'new-model',
          openaiApiKey: 'old-key',
          openaiApiBaseUrl: 'https://old.example/v1',
          openaiApiEmbeddingModel: 'old-model',
        },
      });

      const config = await getSmartRoutingConfig();

      expect(config).toMatchObject({
        llmProviderApiKey: 'new-key',
        llmProviderBaseUrl: 'https://new.example/v1',
        embeddingModel: 'new-model',
      });
      expect(mockUpdate).toHaveBeenCalledWith({
        smartRouting: {
          llmProviderApiKey: 'new-key',
          llmProviderBaseUrl: 'https://new.example/v1',
          embeddingModel: 'new-model',
        },
      });
    });

    it('env var overrides settings', async () => {
      process.env.OPENAI_API_KEY = 'sk-from-env';
      mockGet.mockResolvedValue({ smartRouting: { llmProviderApiKey: 'sk-from-settings' } });
      const config = await getSmartRoutingConfig();
      expect(config.llmProviderApiKey).toBe('sk-from-env');
    });

    it('settings overrides default when no env is present', async () => {
      mockGet.mockResolvedValue({ smartRouting: { llmProviderApiKey: 'sk-from-settings' } });
      const config = await getSmartRoutingConfig();
      expect(config.llmProviderApiKey).toBe('sk-from-settings');
    });

    it('uses default when env is undefined and settings is undefined', async () => {
      mockGet.mockResolvedValue({ smartRouting: {} });
      const config = await getSmartRoutingConfig();
      expect(config.llmProviderApiKey).toBe('');
    });

    it('uses default when env is undefined and settings is null', async () => {
      mockGet.mockResolvedValue({ smartRouting: { llmProviderApiKey: null } });
      const config = await getSmartRoutingConfig();
      expect(config.llmProviderApiKey).toBe('');
    });

    // Empty-string env is treated as "not set" and falls through to settings.
    // NOTE: the transformers used here (expandEnvVars, the numeric/enum ones) are
    // total — they do not throw for realistic inputs — so the transformer-throws
    // `continue`/fall-to-settings path cannot be exercised with real values
    // without modifying src (out of scope). We instead cover the equivalent
    // "empty env string falls through to settings" fall-through path.
    it('empty-string env falls through to settings value', async () => {
      process.env.OPENAI_API_KEY = '';
      mockGet.mockResolvedValue({ smartRouting: { llmProviderApiKey: 'sk-from-settings' } });
      const config = await getSmartRoutingConfig();
      expect(config.llmProviderApiKey).toBe('sk-from-settings');
    });

    it('accepts the legacy OpenAI embedding model alias', async () => {
      process.env.OPENAI_API_EMBEDDING_MODEL = 'legacy-embedding-model';
      const config = await getSmartRoutingConfig();
      expect(config.embeddingModel).toBe('legacy-embedding-model');
    });

    it('prefers EMBEDDING_MODEL over the legacy model alias', async () => {
      process.env.EMBEDDING_MODEL = 'canonical-embedding-model';
      process.env.OPENAI_API_EMBEDDING_MODEL = 'legacy-embedding-model';
      const config = await getSmartRoutingConfig();
      expect(config.embeddingModel).toBe('canonical-embedding-model');
    });
  });

  describe('envOverriddenFields reporting (issue #642)', () => {
    it('reports the env var that shadows a dashboard value', async () => {
      process.env.OPENAI_API_KEY = 'sk-from-env';
      mockGet.mockResolvedValue({ smartRouting: { llmProviderApiKey: 'sk-from-dashboard' } });

      const config = await getSmartRoutingConfig();

      // Resolution order is unchanged (env still wins) — the dashboard just needs
      // to be told, so it can explain why the key it shows is not the key in use.
      expect(config.llmProviderApiKey).toBe('sk-from-env');
      expect(config.envOverriddenFields).toContainEqual({
        field: 'llmProviderApiKey',
        envVar: 'OPENAI_API_KEY',
      });
    });

    it('reports nothing when the dashboard value is the one in use', async () => {
      mockGet.mockResolvedValue({ smartRouting: { llmProviderApiKey: 'sk-from-dashboard' } });

      const config = await getSmartRoutingConfig();

      expect(config.llmProviderApiKey).toBe('sk-from-dashboard');
      expect(config.envOverriddenFields).toEqual([]);
    });

    it('names the alias that actually won, not the first one listed', async () => {
      process.env.OPENAI_API_EMBEDDING_MODEL = 'legacy-alias-model';
      mockGet.mockResolvedValue({ smartRouting: { embeddingModel: 'dashboard-model' } });

      const config = await getSmartRoutingConfig();

      expect(config.embeddingModel).toBe('legacy-alias-model');
      expect(config.envOverriddenFields).toContainEqual({
        field: 'embeddingModel',
        envVar: 'OPENAI_API_EMBEDDING_MODEL',
      });
    });

    it('omits enabled and dbUrl, which the dashboard already handles itself', async () => {
      process.env.SMART_ROUTING_ENABLED = 'true';
      process.env.DB_URL = 'postgres://env/db';

      const config = await getSmartRoutingConfig();

      expect(config.enabled).toBe(true);
      expect(config.dbUrl).toBe('postgres://env/db');
      // #1179 already reflects env enablement in the toggle, and dbUrl renders a
      // `${DB_URL}` placeholder — a "shadowed by env" warning would be noise.
      expect(config.envOverriddenFields).toEqual([]);
    });

    it('treats an empty-string env var as unset, so nothing is reported', async () => {
      process.env.OPENAI_API_KEY = '';
      mockGet.mockResolvedValue({ smartRouting: { llmProviderApiKey: 'sk-from-dashboard' } });

      const config = await getSmartRoutingConfig();

      expect(config.llmProviderApiKey).toBe('sk-from-dashboard');
      expect(config.envOverriddenFields).toEqual([]);
    });
  });

  describe('getSmartRoutingConfig integration — defaults with empty settings & no env', () => {
    it('returns all documented defaults', async () => {
      const config = await getSmartRoutingConfig();
      expect(config).toEqual({
        enabled: false,
        dbUrl: '',
        basePacingDelayMs: 0,
        googleCloudProject: '',
        googleCloudLocation: 'us-central1',
        embeddingProvider: 'openai',
        embeddingEncodingFormat: 'auto',
        embeddingDimensions: undefined,
        embeddingDimensionsApiPassthrough: false,
        llmProviderBaseUrl: 'https://api.openai.com/v1',
        llmProviderApiKey: '',
        embeddingModel: 'text-embedding-3-small',
        azureOpenaiEndpoint: '',
        azureOpenaiApiKey: '',
        azureOpenaiApiVersion: '2024-02-15-preview',
        azureOpenaiEmbeddingDeployment: '',
        azureOpenaiEmbeddingModel: '',
        progressiveDisclosure: false,
        hybridSearchEnabled: false,
        serverDescriptionMode: 'names',
        embeddingMaxTokens: undefined,
        embeddingQueryPrefix: '',
        embeddingDocumentPrefix: '',
        similarityThreshold: undefined,
        fullSchemaTopN: undefined,
        toolDefinitionFields: ['title', 'annotations'],
        codeMode: {
          enabled: false,
          readOnlyVariantEnabled: true,
          timeoutMs: 55000,
          cpuTimeoutMs: 5000,
          memoryLimitMb: 32,
          maxToolCalls: 50,
          maxSearchCalls: 10,
          maxSourceBytes: 32768,
          maxLogBytes: 16384,
          maxToolResultBytes: 524288,
          maxOutputBytes: 65536,
          maxConcurrentRuns: 8,
        },
        envOverriddenFields: [],
      });
    });
  });

  describe('field transformers', () => {
    describe('dbUrl (expandEnvVars)', () => {
      it('uses env value', async () => {
        process.env.DB_URL = 'postgres://env/db';
        const config = await getSmartRoutingConfig();
        expect(config.dbUrl).toBe('postgres://env/db');
      });

      it('uses settings when no env', async () => {
        mockGet.mockResolvedValue({ smartRouting: { dbUrl: 'postgres://settings/db' } });
        const config = await getSmartRoutingConfig();
        expect(config.dbUrl).toBe('postgres://settings/db');
      });

      it("defaults to '' when neither set", async () => {
        const config = await getSmartRoutingConfig();
        expect(config.dbUrl).toBe('');
      });

      it('expands ${VAR} references from process.env and trims', async () => {
        process.env.DB_HOST = 'db.example.com';
        process.env.DB_URL = '  postgres://${DB_HOST}/x  ';
        const config = await getSmartRoutingConfig();
        expect(config.dbUrl).toBe('postgres://db.example.com/x');
        delete process.env.DB_HOST;
      });
    });

    describe('basePacingDelayMs', () => {
      it("parses '250' → 250", async () => {
        process.env.SMART_ROUTING_BASE_PACING_DELAY_MS = '250';
        const config = await getSmartRoutingConfig();
        expect(config.basePacingDelayMs).toBe(250);
      });

      it("NaN 'abc' → 0", async () => {
        process.env.SMART_ROUTING_BASE_PACING_DELAY_MS = 'abc';
        const config = await getSmartRoutingConfig();
        expect(config.basePacingDelayMs).toBe(0);
      });

      it("negative '-5' → 0", async () => {
        process.env.SMART_ROUTING_BASE_PACING_DELAY_MS = '-5';
        const config = await getSmartRoutingConfig();
        expect(config.basePacingDelayMs).toBe(0);
      });
    });

    describe('embeddingProvider', () => {
      it("'azure' → 'azure_openai'", async () => {
        process.env.SMART_ROUTING_EMBEDDING_PROVIDER = 'azure';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingProvider).toBe('azure_openai');
      });

      it("'azure_openai' → 'azure_openai'", async () => {
        process.env.SMART_ROUTING_EMBEDDING_PROVIDER = 'azure_openai';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingProvider).toBe('azure_openai');
      });

      it("'invalid' → 'openai'", async () => {
        process.env.SMART_ROUTING_EMBEDDING_PROVIDER = 'invalid';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingProvider).toBe('openai');
      });
    });

    describe('embeddingEncodingFormat', () => {
      it("'base64' → 'base64'", async () => {
        process.env.SMART_ROUTING_EMBEDDING_ENCODING_FORMAT = 'base64';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingEncodingFormat).toBe('base64');
      });

      it("'float' → 'float'", async () => {
        process.env.SMART_ROUTING_EMBEDDING_ENCODING_FORMAT = 'float';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingEncodingFormat).toBe('float');
      });

      it("'bogus' → 'auto'", async () => {
        process.env.SMART_ROUTING_EMBEDDING_ENCODING_FORMAT = 'bogus';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingEncodingFormat).toBe('auto');
      });
    });

    describe('embeddingDimensions', () => {
      it("parses '768' → 768", async () => {
        process.env.EMBEDDING_DIMENSIONS = '768';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingDimensions).toBe(768);
      });

      it('uses the settings value when the environment variable is absent', async () => {
        mockGet.mockResolvedValue({ smartRouting: { embeddingDimensions: 1536 } });
        const config = await getSmartRoutingConfig();
        expect(config.embeddingDimensions).toBe(1536);
      });

      it.each(['0', '-1', '1.5', 'not-a-number'])('rejects invalid value %s', async (value) => {
        process.env.EMBEDDING_DIMENSIONS = value;
        const config = await getSmartRoutingConfig();
        expect(config.embeddingDimensions).toBeUndefined();
      });
    });

    describe('embeddingDimensionsApiPassthrough', () => {
      it("parses 'true' → true", async () => {
        process.env.EMBEDDING_DIMENSIONS_API_PASSTHROUGH = 'true';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingDimensionsApiPassthrough).toBe(true);
      });

      it('uses the settings value when the environment variable is absent', async () => {
        mockGet.mockResolvedValue({
          smartRouting: { embeddingDimensionsApiPassthrough: true },
        });
        const config = await getSmartRoutingConfig();
        expect(config.embeddingDimensionsApiPassthrough).toBe(true);
      });

      it("treats unrecognized value 'maybe' as false", async () => {
        process.env.EMBEDDING_DIMENSIONS_API_PASSTHROUGH = 'maybe';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingDimensionsApiPassthrough).toBe(false);
      });

      it('defaults to false when neither env nor settings are set', async () => {
        const config = await getSmartRoutingConfig();
        expect(config.embeddingDimensionsApiPassthrough).toBe(false);
      });
    });

    describe('serverDescriptionMode', () => {
      it("'full' → 'full'", async () => {
        process.env.SMART_ROUTING_SERVER_DESCRIPTION_MODE = 'full';
        const config = await getSmartRoutingConfig();
        expect(config.serverDescriptionMode).toBe('full');
      });

      it("'verbose' → 'names'", async () => {
        process.env.SMART_ROUTING_SERVER_DESCRIPTION_MODE = 'verbose';
        const config = await getSmartRoutingConfig();
        expect(config.serverDescriptionMode).toBe('names');
      });
    });

    describe('embeddingMaxTokens', () => {
      it("'8000' → 8000", async () => {
        process.env.EMBEDDING_MAX_TOKENS = '8000';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingMaxTokens).toBe(8000);
      });

      it("'0' → undefined", async () => {
        process.env.EMBEDDING_MAX_TOKENS = '0';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingMaxTokens).toBeUndefined();
      });

      it("'-1' → undefined", async () => {
        process.env.EMBEDDING_MAX_TOKENS = '-1';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingMaxTokens).toBeUndefined();
      });

      it("NaN 'nope' → undefined", async () => {
        process.env.EMBEDDING_MAX_TOKENS = 'nope';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingMaxTokens).toBeUndefined();
      });
    });

    describe('codeMode.maxSearchCalls', () => {
      it("parses env '25' → 25, independent of maxToolCalls", async () => {
        process.env.SMART_ROUTING_CODE_MODE_MAX_SEARCH_CALLS = '25';
        const config = await getSmartRoutingConfig();
        expect(config.codeMode.maxSearchCalls).toBe(25);
        expect(config.codeMode.maxToolCalls).toBe(50);
        expect(config.envOverriddenFields).toContainEqual({
          field: 'codeMode.maxSearchCalls',
          envVar: 'SMART_ROUTING_CODE_MODE_MAX_SEARCH_CALLS',
        });
      });

      it('accepts the 1 and 100 bounds', async () => {
        process.env.SMART_ROUTING_CODE_MODE_MAX_SEARCH_CALLS = '1';
        expect((await getSmartRoutingConfig()).codeMode.maxSearchCalls).toBe(1);
        process.env.SMART_ROUTING_CODE_MODE_MAX_SEARCH_CALLS = '100';
        expect((await getSmartRoutingConfig()).codeMode.maxSearchCalls).toBe(100);
      });

      it.each(['0', '101', '2.5', 'many'])(
        "ignores out-of-range or non-integer env '%s' and falls back to settings",
        async (raw) => {
          process.env.SMART_ROUTING_CODE_MODE_MAX_SEARCH_CALLS = raw;
          mockGet.mockResolvedValue({ smartRouting: { codeMode: { maxSearchCalls: 7 } } });
          const config = await getSmartRoutingConfig();
          expect(config.codeMode.maxSearchCalls).toBe(7);
        },
      );

      it('falls back to the default of 10 when neither env nor settings is valid', async () => {
        mockGet.mockResolvedValue({ smartRouting: { codeMode: { maxSearchCalls: 500 } } });
        const config = await getSmartRoutingConfig();
        expect(config.codeMode.maxSearchCalls).toBe(10);
      });
    });

    describe('embedding prefixes', () => {
      it('keeps env prefixes verbatim, including the trailing space', async () => {
        process.env.SMART_ROUTING_EMBEDDING_QUERY_PREFIX = 'task: search result | query: ';
        process.env.SMART_ROUTING_EMBEDDING_DOCUMENT_PREFIX = 'title: none | text: ';
        const config = await getSmartRoutingConfig();
        expect(config.embeddingQueryPrefix).toBe('task: search result | query: ');
        expect(config.embeddingDocumentPrefix).toBe('title: none | text: ');
        expect(config.envOverriddenFields).toEqual(
          expect.arrayContaining([
            { field: 'embeddingQueryPrefix', envVar: 'SMART_ROUTING_EMBEDDING_QUERY_PREFIX' },
            { field: 'embeddingDocumentPrefix', envVar: 'SMART_ROUTING_EMBEDDING_DOCUMENT_PREFIX' },
          ]),
        );
      });

      it('reads prefixes from settings when env is absent', async () => {
        mockGet.mockResolvedValue({
          smartRouting: { embeddingQueryPrefix: 'query: ', embeddingDocumentPrefix: 'passage: ' },
        });
        const config = await getSmartRoutingConfig();
        expect(config.embeddingQueryPrefix).toBe('query: ');
        expect(config.embeddingDocumentPrefix).toBe('passage: ');
      });
    });

    describe('search result settings', () => {
      it('reads the threshold and top-N from env and reports the override', async () => {
        process.env.SMART_ROUTING_SIMILARITY_THRESHOLD = '0.45';
        process.env.SMART_ROUTING_FULL_SCHEMA_TOP_N = '3';
        const config = await getSmartRoutingConfig();
        expect(config.similarityThreshold).toBe(0.45);
        expect(config.fullSchemaTopN).toBe(3);
        expect(config.envOverriddenFields).toEqual(
          expect.arrayContaining([
            { field: 'similarityThreshold', envVar: 'SMART_ROUTING_SIMILARITY_THRESHOLD' },
            { field: 'fullSchemaTopN', envVar: 'SMART_ROUTING_FULL_SCHEMA_TOP_N' },
          ]),
        );
      });

      it('reads them from settings when env is absent, 0 included', async () => {
        mockGet.mockResolvedValue({ smartRouting: { similarityThreshold: 0, fullSchemaTopN: 0 } });
        const config = await getSmartRoutingConfig();
        expect(config.similarityThreshold).toBe(0);
        expect(config.fullSchemaTopN).toBe(0);
      });

      it('falls back to the defaults for invalid env values', async () => {
        process.env.SMART_ROUTING_SIMILARITY_THRESHOLD = '1.5';
        process.env.SMART_ROUTING_FULL_SCHEMA_TOP_N = '-1';
        const config = await getSmartRoutingConfig();
        expect(config.similarityThreshold).toBeUndefined();
        expect(config.fullSchemaTopN).toBeUndefined();
      });

      it('reads the tool definition fields from env and reports the override', async () => {
        process.env.SMART_ROUTING_TOOL_DEFINITION_FIELDS = 'outputSchema, title';
        const config = await getSmartRoutingConfig();
        expect(config.toolDefinitionFields).toEqual(['title', 'outputSchema']);
        expect(config.envOverriddenFields).toContainEqual({
          field: 'toolDefinitionFields',
          envVar: 'SMART_ROUTING_TOOL_DEFINITION_FIELDS',
        });
      });

      it('takes "none" in env as no optional fields', async () => {
        process.env.SMART_ROUTING_TOOL_DEFINITION_FIELDS = 'none';
        const config = await getSmartRoutingConfig();
        expect(config.toolDefinitionFields).toEqual([]);
      });

      it('reads the tool definition fields from settings, an empty list included', async () => {
        mockGet.mockResolvedValue({ smartRouting: { toolDefinitionFields: [] } });
        const config = await getSmartRoutingConfig();
        expect(config.toolDefinitionFields).toEqual([]);
      });

      it('skips an invalid env value for the tool definition fields', async () => {
        process.env.SMART_ROUTING_TOOL_DEFINITION_FIELDS = 'icons,favicon';
        mockGet.mockResolvedValue({ smartRouting: { toolDefinitionFields: ['icons'] } });
        const config = await getSmartRoutingConfig();
        expect(config.toolDefinitionFields).toEqual(['icons']);
        expect(config.envOverriddenFields).toEqual([]);
      });
    });
  });

  describe('settings override via mockGet', () => {
    it('uses settings values when env absent', async () => {
      mockGet.mockResolvedValue({
        smartRouting: { llmProviderApiKey: 'sk-set', embeddingProvider: 'azure' },
      });
      const config = await getSmartRoutingConfig();
      expect(config.llmProviderApiKey).toBe('sk-set');
      expect(config.embeddingProvider).toBe('azure_openai');
    });

    it('env wins when both env and settings present', async () => {
      process.env.SMART_ROUTING_EMBEDDING_PROVIDER = 'openai';
      mockGet.mockResolvedValue({ smartRouting: { embeddingProvider: 'azure' } });
      const config = await getSmartRoutingConfig();
      expect(config.embeddingProvider).toBe('openai');
    });

    it('falls back to defaults when systemConfig.smartRouting is undefined', async () => {
      mockGet.mockResolvedValue({});
      const config = await getSmartRoutingConfig();
      expect(config.enabled).toBe(false);
      expect(config.serverDescriptionMode).toBe('names');
    });
  });
});

describe('search result setting parsers', () => {
  it('accepts a similarity threshold in [0, 1] only', () => {
    expect(parseSimilarityThreshold('0.4')).toBe(0.4);
    expect(parseSimilarityThreshold(0)).toBe(0);
    expect(parseSimilarityThreshold(1)).toBe(1);
    expect(parseSimilarityThreshold(-0.1)).toBeUndefined();
    expect(parseSimilarityThreshold(1.1)).toBeUndefined();
    expect(parseSimilarityThreshold('abc')).toBeUndefined();
    expect(parseSimilarityThreshold('')).toBeUndefined();
    expect(parseSimilarityThreshold(null)).toBeUndefined();
  });

  it('rejects types Number() would coerce', () => {
    for (const value of [true, false, [0.5], [], {}]) {
      expect(parseSimilarityThreshold(value)).toBeUndefined();
      expect(parseFullSchemaTopN(value)).toBeUndefined();
    }
  });

  it('accepts a non-negative integer top-N only', () => {
    expect(parseFullSchemaTopN('3')).toBe(3);
    expect(parseFullSchemaTopN(0)).toBe(0);
    expect(parseFullSchemaTopN(2.5)).toBeUndefined();
    expect(parseFullSchemaTopN(-1)).toBeUndefined();
    expect(parseFullSchemaTopN('x')).toBeUndefined();
    expect(parseFullSchemaTopN(' ')).toBeUndefined();
    expect(parseFullSchemaTopN(undefined)).toBeUndefined();
  });
});

describe('parseToolDefinitionFields', () => {
  it('returns known fields deduplicated, in result order', () => {
    expect(parseToolDefinitionFields(['_meta', 'title', 'title'])).toEqual(['title', '_meta']);
    expect(parseToolDefinitionFields(' icons , annotations ')).toEqual(['annotations', 'icons']);
  });

  it('treats an empty list, "none" and a blank string as no fields', () => {
    expect(parseToolDefinitionFields([])).toEqual([]);
    expect(parseToolDefinitionFields('none')).toEqual([]);
    expect(parseToolDefinitionFields(' ')).toEqual([]);
  });

  it('rejects unknown fields and non-list values', () => {
    expect(parseToolDefinitionFields(['title', 'inputSchema'])).toBeUndefined();
    expect(parseToolDefinitionFields(['Title'])).toBeUndefined();
    expect(parseToolDefinitionFields([1])).toBeUndefined();
    for (const value of [null, undefined, true, 3, {}]) {
      expect(parseToolDefinitionFields(value)).toBeUndefined();
    }
  });
});
