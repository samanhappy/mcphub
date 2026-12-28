const mockGoogleCloudEmbedding = jest.fn();
jest.mock('../../src/services/googleCloudEmbeddingService.js', () => ({
  generateGoogleCloudEmbedding: mockGoogleCloudEmbedding,
}));

const mockVectorRepository = {
  countByServerNameAndModel: jest.fn(),
  getToolIdentityByServerNameAndModel: jest.fn(),
  findByContentIdentity: jest.fn(),
  findEmbeddingStatus: jest.fn(),
  saveEmbedding: jest.fn(),
  searchSimilar: jest.fn(),
  deleteByServerName: jest.fn(),
  deleteStaleToolEmbeddings: jest.fn(),
  deleteToolEmbeddingsByContentIds: jest.fn(),
};

const mockGetRepositoryFactory = jest.fn(() => () => mockVectorRepository);
const mockGetAppDataSource = jest.fn();
const mockIsDatabaseConnected = jest.fn();
const mockInitializeDatabase = jest.fn();
const mockReconnectDatabase = jest.fn();
const mockGetSmartRoutingConfig = jest.fn();
const mockFindServerById = jest.fn();
const mockEmbeddingCreate = jest.fn();
const mockEmbeddingPost = jest.fn();
const mockOpenAIConstructor = jest.fn();
const mockGetServerDao = jest.fn(() => ({
  findById: mockFindServerById,
}));
const mockEmitStreamEvent = jest.fn();
const mockAxiosPost = jest.fn();
const mockGetServersInfo = jest.fn();

jest.mock('../../src/services/mcpService.js', () => ({
  getServersInfo: mockGetServersInfo,
}));

const mockResyncCredentialServers = jest.fn(async () => undefined);
jest.mock('../../src/services/credentialServerIndexService.js', () => ({
  resyncCredentialServers: mockResyncCredentialServers,
}));

jest.mock('axios', () => ({
  post: mockAxiosPost,
}));

jest.mock('../../src/db/index.js', () => ({
  getRepositoryFactory: mockGetRepositoryFactory,
}));

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: mockGetAppDataSource,
  isDatabaseConnected: mockIsDatabaseConnected,
  initializeDatabase: mockInitializeDatabase,
  reconnectDatabase: mockReconnectDatabase,
}));

jest.mock('../../src/utils/smartRouting.js', () => ({
  ...jest.requireActual('../../src/utils/smartRouting.js'),
  getSmartRoutingConfig: mockGetSmartRoutingConfig,
}));

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: mockGetServerDao,
}));

jest.mock('../../src/services/logService.js', () => ({
  __esModule: true,
  default: {
    emitStreamEvent: mockEmitStreamEvent,
  },
}));

jest.mock('openai', () => ({
  __esModule: true,
  default: class MockOpenAI {
    apiKey?: string;
    post = mockEmbeddingPost;
    embeddings = {
      create: mockEmbeddingCreate,
    };

    constructor(config: { apiKey?: string }) {
      this.apiKey = config.apiKey;
      mockOpenAIConstructor(config);
    }
  },
}));

import {
  buildServerSearchableText,
  buildToolSearchableText,
  buildToolSetHash,
  clearQueryEmbeddingCache,
  registerFullResyncRequester,
  removeServerToolEmbeddings,
  removeToolEmbeddings,
  saveToolsAsVectorEmbeddings,
  searchToolsByVector,
  searchToolsByVectorDetailed,
  syncAllServerToolsEmbeddings,
} from '../../src/services/vectorSearchService.js';
import { QueryEmbeddingCache } from '../../src/services/queryEmbeddingCache.js';
import { createHash } from 'node:crypto';

describe('vectorSearchService', () => {
  it('uses Google Cloud ADC for query embeddings and caches by project and location', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'google_gemini',
      googleCloudProject: 'nitraai',
      googleCloudLocation: 'us-central1',
      embeddingModel: 'gemini-embedding-001',
      embeddingDimensions: 768,
    });
    mockGoogleCloudEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);
    mockVectorRepository.searchSimilar.mockResolvedValue([]);
    await searchToolsByVector('find pod logs');
    await searchToolsByVector('find pod logs');
    expect(mockGoogleCloudEmbedding).toHaveBeenCalledTimes(1);
    expect(mockGoogleCloudEmbedding).toHaveBeenCalledWith('find pod logs', 'query', {
      project: 'nitraai',
      location: 'us-central1',
      model: 'gemini-embedding-001',
      dimensions: 768,
    });
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'google_gemini',
      googleCloudProject: 'another-project',
      googleCloudLocation: 'us-central1',
      embeddingModel: 'gemini-embedding-001',
      embeddingDimensions: 768,
    });
    await searchToolsByVector('find pod logs');
    expect(mockGoogleCloudEmbedding).toHaveBeenCalledTimes(2);
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'google_gemini',
      googleCloudProject: 'another-project',
      googleCloudLocation: 'europe-west4',
      embeddingModel: 'gemini-embedding-001',
      embeddingDimensions: 768,
    });
    await searchToolsByVector('find pod logs');
    expect(mockGoogleCloudEmbedding).toHaveBeenCalledTimes(3);
    expect(mockGoogleCloudEmbedding).toHaveBeenLastCalledWith(
      'find pod logs',
      'query',
      expect.objectContaining({ project: 'another-project', location: 'europe-west4' }),
    );
  });

  beforeEach(() => {
    clearQueryEmbeddingCache();
    jest.clearAllMocks();
    mockEmbeddingCreate.mockReset();
    mockOpenAIConstructor.mockReset();
    mockAxiosPost.mockReset();

    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      llmProviderBaseUrl: 'https://api.openai.com/v1',
      llmProviderApiKey: '',
      embeddingDimensions: undefined,
    });
    mockGetServersInfo.mockResolvedValue([]);
    mockFindServerById.mockResolvedValue({
      name: 'redis',
      description: 'Fast in-memory data store and cache',
    });
    mockIsDatabaseConnected.mockReturnValue(true);
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: jest.fn(async (sql: string) => {
        if (sql.includes('format_type')) {
          return [{ formatted_type: 'vector(100)', atttypmod: 100 }];
        }
        if (sql.includes('SELECT atttypmod as dimensions')) {
          return [{ dimensions: 100 }];
        }
        if (sql.includes('GROUP BY dimensions, model')) {
          return [{ dimensions: 100, model: 'text-embedding-3-small', count: 1 }];
        }
        return [];
      }),
    });
  });

  describe('searchToolsByVectorDetailed', () => {
    const tool = (serverName: string, similarity: number) => ({
      embedding: { metadata: { serverName, toolName: 'read' }, text_content: 'read' },
      similarity,
    });
    const server = { embedding: { content_id: 'chat' }, similarity: 1 };

    it('keeps SQL ranks across scope filtering, server blending and ties', async () => {
      const searchSimilarWithStatus = jest
        .fn()
        .mockResolvedValueOnce({
          status: 'ok',
          results: [tool('hidden', 1), tool('a', 0.8), tool('b', 0.8), tool('chat', 0.78)],
        })
        .mockResolvedValueOnce({ status: 'ok', results: [server] });
      mockGetRepositoryFactory.mockReturnValueOnce(() => ({
        ...mockVectorRepository,
        searchSimilarWithStatus,
      }));
      const result = await searchToolsByVectorDetailed('read', 4, 0.7, ['a', 'b', 'chat']);
      expect(result.status).toBe('ok');
      expect(result.results.map((hit) => hit.sqlRank)).toEqual([3, 1, 2]);
      expect(result.results[0].similarity).toBeCloseTo(0.824);
      expect(result.results[0].toolSimilarity).toBe(0.78);
    });

    it('does not blend degraded tool rows and keeps the legacy blend and shape', async () => {
      const results = [tool('chat', 0.5)];
      const searchSimilarWithStatus = jest
        .fn()
        .mockResolvedValueOnce({ status: 'degraded', results })
        .mockResolvedValueOnce({ status: 'ok', results: [server] });
      const repository = { ...mockVectorRepository, searchSimilarWithStatus };
      mockGetRepositoryFactory
        .mockReturnValueOnce(() => repository)
        .mockReturnValueOnce(() => repository);
      expect(await searchToolsByVectorDetailed('read')).toMatchObject({
        status: 'degraded',
        results: [{ similarity: 0.5, toolSimilarity: 0.5, sqlRank: 0 }],
      });
      mockVectorRepository.searchSimilar
        .mockResolvedValueOnce(results)
        .mockResolvedValueOnce([server]);
      const [legacy] = await searchToolsByVector('read');
      expect(legacy.similarity).toBeCloseTo(0.6);
      expect(legacy).not.toHaveProperty('sqlRank');
    });

    it('ignores degraded server boosts and propagates tool search errors', async () => {
      const searchSimilarWithStatus = jest
        .fn()
        .mockResolvedValueOnce({ status: 'ok', results: [tool('chat', 0.8)] })
        .mockResolvedValueOnce({ status: 'degraded', results: [{ ...server, similarity: 0.5 }] })
        .mockResolvedValueOnce({ status: 'error', results: [] })
        .mockResolvedValueOnce({ status: 'ok', results: [server] });
      const repository = { ...mockVectorRepository, searchSimilarWithStatus };
      mockGetRepositoryFactory
        .mockReturnValueOnce(() => repository)
        .mockReturnValueOnce(() => repository);
      expect(await searchToolsByVectorDetailed('read')).toMatchObject({
        status: 'ok',
        results: [{ similarity: 0.8, toolSimilarity: 0.8 }],
      });
      expect(await searchToolsByVectorDetailed('read')).toEqual({ status: 'error', results: [] });
    });

    it('supports repositories with only searchSimilar', async () => {
      mockVectorRepository.searchSimilar
        .mockResolvedValueOnce([tool('chat', 0.5)])
        .mockResolvedValueOnce([]);
      expect(await searchToolsByVectorDetailed('read')).toMatchObject({
        status: 'ok',
        results: [{ similarity: 0.5, sqlRank: 0 }],
      });
    });

    it('short-circuits empty scopes and reports embedding failures', async () => {
      expect(await searchToolsByVectorDetailed('read', 1, 0, ['chat'], [])).toEqual({
        status: 'ok',
        results: [],
      });
      expect(mockGetRepositoryFactory).not.toHaveBeenCalled();
      mockGetSmartRoutingConfig.mockResolvedValueOnce({
        embeddingProvider: 'google_gemini',
        googleCloudProject: 'test',
        googleCloudLocation: 'us-central1',
        embeddingModel: 'gemini-embedding-001',
      });
      mockGoogleCloudEmbedding.mockRejectedValueOnce(new Error('embedding failed'));
      expect(await searchToolsByVectorDetailed('read')).toEqual({ status: 'error', results: [] });
      expect(mockGoogleCloudEmbedding).toHaveBeenCalled();
      expect(mockVectorRepository.searchSimilar).not.toHaveBeenCalled();
    });

    it('passes a non-empty tool whitelist to the tool query and omits it from the server query', async () => {
      const searchSimilarWithStatus = jest
        .fn()
        .mockResolvedValueOnce({ status: 'ok', results: [tool('chat', 0.8)] })
        .mockResolvedValueOnce({ status: 'ok', results: [server] });
      mockGetRepositoryFactory.mockReturnValueOnce(() => ({
        ...mockVectorRepository,
        searchSimilarWithStatus,
      }));
      await searchToolsByVectorDetailed('read', 4, 0.7, ['chat'], ['chat:read']);
      expect(searchSimilarWithStatus).toHaveBeenNthCalledWith(
        1,
        expect.any(Array),
        4,
        0.7,
        ['tool'],
        ['chat'],
        ['chat:read'],
        'text-embedding-3-small',
      );
      expect(searchSimilarWithStatus.mock.calls[1][3]).toEqual(['server']);
      expect(searchSimilarWithStatus.mock.calls[1][5]).toBeUndefined();
    });
  });

  it('reranks tool results using server similarity and reuses one query embedding', async () => {
    mockVectorRepository.searchSimilar.mockImplementation(
      async (_embedding: number[], _limit: number, _threshold: number, contentTypes?: string[]) => {
        if (contentTypes?.includes('tool')) {
          return [
            {
              embedding: {
                metadata: JSON.stringify({
                  serverName: 'redis',
                  toolName: 'redis-set',
                  description: 'Set a cache value',
                  inputSchema: {},
                }),
                text_content: 'redis-set Set a cache value',
              },
              similarity: 0.7,
            },
            {
              embedding: {
                metadata: JSON.stringify({
                  serverName: 'mail',
                  toolName: 'mail-send',
                  description: 'Send an email',
                  inputSchema: {},
                }),
                text_content: 'mail-send Send an email',
              },
              similarity: 0.75,
            },
          ];
        }

        return [
          {
            embedding: {
              content_id: 'redis',
              metadata: JSON.stringify({
                serverName: 'redis',
                description: 'Fast in-memory data store and cache',
              }),
              text_content: 'redis Fast in-memory data store and cache',
            },
            similarity: 1,
          },
          {
            embedding: {
              content_id: 'mail',
              metadata: JSON.stringify({
                serverName: 'mail',
                description: 'SMTP email server',
              }),
              text_content: 'mail SMTP email server',
            },
            similarity: 0,
          },
        ];
      },
    );

    const results = await searchToolsByVector('缓存操作', 10, 0.7);

    expect(results.map((result) => result.toolName)).toEqual(['redis-set', 'mail-send']);
    expect(results[0].similarity).toBeCloseTo(0.76);
    expect(results[1].similarity).toBeCloseTo(0.6);
    // The raw tool similarity is kept next to the blended ranking score
    expect(results.map((result) => result.toolSimilarity)).toEqual([0.7, 0.75]);
    expect(mockVectorRepository.searchSimilar).toHaveBeenCalledTimes(2);
    expect(mockVectorRepository.searchSimilar.mock.calls[0][0]).toBe(
      mockVectorRepository.searchSimilar.mock.calls[1][0],
    );
  });

  it('scopes the search to the requested servers in SQL, not after the limit', async () => {
    // Regression: the server filter used to be applied in JS *after* the
    // database had already returned the global top-`limit` rows. Embeddings are
    // keyed per server and the same tool set usually exists under several
    // server entries (read-only entry, write twin, per-user copies), so a
    // group-scoped search spent its whole budget on rows it then discarded and
    // could return nothing while good matches sat above the threshold.
    mockVectorRepository.searchSimilar.mockImplementation(
      async (
        _embedding: number[],
        limit: number,
        _threshold: number,
        contentTypes?: string[],
        serverNames?: string[],
      ) => {
        // Ordered by similarity like `ORDER BY similarity DESC` does: the
        // copies the caller did NOT ask for score higher than the one it did.
        const rows = contentTypes?.includes('tool')
          ? [
              {
                serverName: 'redis',
                toolName: 'redis-get',
                text: 'redis-get Read a cache value',
                similarity: 0.9,
              },
              {
                serverName: 'redis-rw',
                toolName: 'redis-rw-get',
                text: 'redis-rw-get Read a cache value',
                similarity: 0.8,
              },
              {
                serverName: 'redis-me',
                toolName: 'redis-me-get',
                text: 'redis-me-get Read a cache value',
                similarity: 0.65,
              },
            ]
          : [];

        // Stand in for the SQL predicate: the database filters, then limits.
        return rows
          .filter((row) => !serverNames || serverNames.includes(row.serverName))
          .slice(0, limit)
          .map((row) => ({
            embedding: {
              metadata: JSON.stringify({
                serverName: row.serverName,
                toolName: row.toolName,
                description: 'Read a cache value',
                inputSchema: {},
              }),
              text_content: row.text,
            },
            similarity: row.similarity,
          }));
      },
    );

    const results = await searchToolsByVector('read a cache value', 1, 0.3, ['redis-me']);

    expect(results.map((result) => result.toolName)).toEqual(['redis-me-get']);
    for (const call of mockVectorRepository.searchSimilar.mock.calls) {
      expect(call[4]).toEqual(['redis-me']);
    }
  });

  it('passes the eligible tool IDs to the database before ranking', async () => {
    mockVectorRepository.searchSimilar.mockResolvedValue([]);
    await searchToolsByVector('read messages', 1, 0.3, ['chat'], ['chat:chat-read']);
    expect(mockVectorRepository.searchSimilar).toHaveBeenCalledWith(
      expect.any(Array),
      1,
      0.3,
      ['tool'],
      ['chat'],
      ['chat:chat-read'],
      'text-embedding-3-small',
    );
    mockVectorRepository.searchSimilar.mockClear();
    expect(await searchToolsByVector('read messages', 1, 0.3, ['chat'], [])).toEqual([]);
    expect(mockVectorRepository.searchSimilar).not.toHaveBeenCalled();
  });

  it('leaves the search unscoped when no server names are given', async () => {
    mockVectorRepository.searchSimilar.mockResolvedValue([]);

    await searchToolsByVector('anything', 10, 0.3);

    for (const call of mockVectorRepository.searchSimilar.mock.calls) {
      expect(call[4]).toBeUndefined();
    }
  });

  it('preserves the original tool similarity when no server score is available', async () => {
    mockVectorRepository.searchSimilar.mockImplementation(
      async (_embedding: number[], _limit: number, _threshold: number, contentTypes?: string[]) => {
        if (contentTypes?.includes('tool')) {
          return [
            {
              embedding: {
                metadata: JSON.stringify({
                  serverName: 'redis',
                  toolName: 'redis-set',
                  description: 'Set a cache value',
                  inputSchema: {},
                }),
                text_content: 'redis-set Set a cache value',
              },
              similarity: 0.82,
            },
          ];
        }

        return [];
      },
    );

    const results = await searchToolsByVector('缓存操作', 10, 0.7);

    expect(results).toHaveLength(1);
    expect(results[0].similarity).toBeCloseTo(0.82);
  });

  it('saves a server embedding alongside tool embeddings', async () => {
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);

    await saveToolsAsVectorEmbeddings('redis', [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string' },
          },
        },
      } as any,
    ]);

    expect(mockVectorRepository.deleteStaleToolEmbeddings).toHaveBeenCalledWith(
      'redis',
      ['redis:redis-get'],
      'text-embedding-3-small',
    );

    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'server',
      'redis',
      'redis Fast in-memory data store and cache',
      expect.any(Array),
      {
        serverName: 'redis',
        description: 'Fast in-memory data store and cache',
      },
      'text-embedding-3-small',
    );
  });

  describe('embedding mutation races (#703)', () => {
    const tool = { name: 'redis-get', description: 'Get a value', inputSchema: {} };

    afterEach(() => {
      mockVectorRepository.saveEmbedding.mockReset();
      mockVectorRepository.deleteByServerName.mockReset();
    });

    const pauseGeneration = () => {
      let resume!: () => void;
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => (signalStarted = resolve));
      const paused = new Promise<void>((resolve) => (resume = resolve));
      const response = { data: [{ embedding: Array(100).fill(0.1) }] };
      const config = {
        enabled: true,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'openai',
        embeddingEncodingFormat: 'float',
        embeddingModel: 'text-embedding-3-small',
        llmProviderBaseUrl: 'https://api.openai.com/v1',
        llmProviderApiKey: 'sk-race-test',
        basePacingDelayMs: 0,
      };
      mockGetSmartRoutingConfig.mockResolvedValue(config);
      mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
      mockEmbeddingCreate
        .mockImplementationOnce(async () => {
          signalStarted();
          await paused;
          return response;
        })
        .mockResolvedValue(response);
      return { started, resume, config };
    };

    it('does not recreate rows when cleanup completes during generation', async () => {
      const { started, resume } = pauseGeneration();
      const sync = saveToolsAsVectorEmbeddings('redis', [tool]);
      await started;
      try {
        await removeServerToolEmbeddings('redis');
        expect(mockVectorRepository.deleteByServerName).toHaveBeenCalledWith('redis');
      } finally {
        resume();
        await sync;
      }
      expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
    });

    it.each([null, { name: 'redis', enabled: false }])(
      'does not write an old server snapshot after deletion or disable (%j)',
      async (server) => {
        mockFindServerById.mockResolvedValue(server);
        await saveToolsAsVectorEmbeddings('redis', [tool]);
        expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
      },
    );

    it('orders cleanup after persistence that has already started', async () => {
      const rows = new Set<string>();
      let resume!: () => void;
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => (signalStarted = resolve));
      const paused = new Promise<void>((resolve) => (resume = resolve));
      mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
      mockVectorRepository.saveEmbedding
        .mockImplementationOnce(async () => {
          signalStarted();
          await paused;
          rows.add('tool');
        })
        .mockImplementation(async () => rows.add('server'));
      mockVectorRepository.deleteByServerName.mockImplementation(async () => rows.clear());
      const sync = saveToolsAsVectorEmbeddings('redis', [tool]);
      await started;
      const cleanup = removeServerToolEmbeddings('redis');
      resume();
      await Promise.all([sync, cleanup]);
      expect(rows.size).toBe(0);
    });

    it('checks live server state again after generation', async () => {
      const { started, resume } = pauseGeneration();
      const sync = saveToolsAsVectorEmbeddings('redis', [tool]);
      await started;
      mockFindServerById.mockResolvedValue({ name: 'redis', enabled: false });
      resume();
      await sync;
      expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
    });

    it('allows a fresh sync after cleanup invalidates an older batch', async () => {
      const { started, resume } = pauseGeneration();
      const oldSync = saveToolsAsVectorEmbeddings('redis', [tool]);
      await started;
      await removeServerToolEmbeddings('redis');
      resume();
      await oldSync;
      await saveToolsAsVectorEmbeddings('redis', [tool]);
      expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(2);
    });

    it('does not invalidate another server while cleaning up', async () => {
      const { started, resume } = pauseGeneration();
      const oldSync = saveToolsAsVectorEmbeddings('redis', [tool]);
      await started;
      mockFindServerById.mockImplementation(async (name: string) => ({ name }));
      const otherSync = saveToolsAsVectorEmbeddings('fetch', [tool]);
      await removeServerToolEmbeddings('redis');
      resume();
      await Promise.all([oldSync, otherSync]);
      expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(2);
      expect(
        mockVectorRepository.saveEmbedding.mock.calls.every(
          (call) => call[4].serverName === 'fetch',
        ),
      ).toBe(true);
    });

    it('continues processing after a persistence failure', async () => {
      mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
      mockVectorRepository.saveEmbedding.mockRejectedValueOnce(new Error('write failed'));
      await expect(saveToolsAsVectorEmbeddings('redis', [tool])).rejects.toThrow('write failed');
      await removeServerToolEmbeddings('redis');
      mockVectorRepository.saveEmbedding.mockResolvedValue({});
      await saveToolsAsVectorEmbeddings('redis', [tool]);
      expect(mockVectorRepository.deleteByServerName).toHaveBeenCalledWith('redis');
      expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(3);
    });

    it('keeps document batches valid when only query settings change', async () => {
      const { started, resume, config } = pauseGeneration();
      const sync = saveToolsAsVectorEmbeddings('redis', [tool]);
      await started;
      mockGetSmartRoutingConfig.mockResolvedValue({ ...config, embeddingQueryPrefix: 'query: ' });
      resume();
      await sync;
      expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(2);
    });

    it.each([
      { embeddingModel: 'new-model' },
      { embeddingDimensions: 256 },
      { embeddingProvider: 'azure_openai' },
      { embeddingDocumentPrefix: 'new prefix: ' },
      { enabled: false },
    ])('discards a batch when embedding settings change during generation (%j)', async (change) => {
      const { started, resume, config } = pauseGeneration();
      const sync = saveToolsAsVectorEmbeddings('redis', [tool]);
      // Attach before resuming to avoid an unhandled rejection.
      const result = expect(sync).rejects.toThrow('Embedding configuration changed');
      await started;
      mockGetSmartRoutingConfig.mockResolvedValue({ ...config, ...change });
      resume();
      await result;
      expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
      expect(
        mockEmbeddingCreate.mock.calls.every(
          ([payload]) => payload.model === config.embeddingModel,
        ),
      ).toBe(true);
    });

    it('discards a server metadata batch when server tags change during generation', async () => {
      const { started, resume } = pauseGeneration();
      mockFindServerById.mockResolvedValue({
        name: 'redis',
        enabled: true,
        tags: ['old'],
      });
      mockVectorRepository.findEmbeddingStatus.mockResolvedValueOnce(null);

      const sync = saveToolsAsVectorEmbeddings('redis', [], {
        partial: true,
        serverMetadataOnly: true,
      });
      await started;
      mockFindServerById.mockResolvedValue({
        name: 'redis',
        enabled: true,
        tags: ['new'],
      });
      resume();
      await sync;

      expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
    });

    it('persists current tool embeddings and skips only the stale server row when tags change mid-sync', async () => {
      const { started, resume } = pauseGeneration();
      mockFindServerById.mockResolvedValue({
        name: 'redis',
        description: 'Fast store',
        enabled: true,
        tags: ['old'],
      });
      mockVectorRepository.findEmbeddingStatus.mockResolvedValue(null);

      const sync = saveToolsAsVectorEmbeddings('redis', [tool]);
      await started;
      mockFindServerById.mockResolvedValue({
        name: 'redis',
        description: 'Fast store',
        enabled: true,
        tags: ['new'],
      });
      resume();
      await sync;

      expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
        'tool',
        'redis:redis-get',
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
        'text-embedding-3-small',
      );
      expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalledWith(
        'server',
        'redis',
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });
  });

  it('preserves sibling embeddings during a partial tool update', async () => {
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(2);
    mockVectorRepository.saveEmbedding.mockResolvedValue({});

    await saveToolsAsVectorEmbeddings(
      'redis',
      [
        {
          name: 'redis-get',
          description: 'Updated description',
          inputSchema: { type: 'object' },
        },
      ],
      { partial: true },
    );

    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'tool',
      'redis:redis-get',
      expect.any(String),
      expect.any(Array),
      expect.any(Object),
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.deleteStaleToolEmbeddings).not.toHaveBeenCalled();
    expect(mockVectorRepository.deleteByServerName).not.toHaveBeenCalled();
  });

  describe('partial updates (one view of the index, e.g. one user of a credential server)', () => {
    const getTool = {
      name: 'redis-get',
      description: 'Get a cache value',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
    };
    const setTool = {
      name: 'redis-set',
      description: 'Set a cache value',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
    };
    const currentServerRow = {
      model: 'text-embedding-3-small',
      text_content: 'redis Fast in-memory data store and cache',
      hasEmbedding: true,
    };
    const savedToolIds = () =>
      mockVectorRepository.saveEmbedding.mock.calls
        .filter((call) => call[0] === 'tool')
        .map((call) => call[1]);

    beforeEach(() => {
      mockVectorRepository.saveEmbedding.mockResolvedValue({});
      mockVectorRepository.findEmbeddingStatus.mockResolvedValue(currentServerRow);
    });

    it('embeds only the tools whose stored text is missing or different', async () => {
      mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
        { contentId: 'redis:redis-get', textContent: 'redis-get Get a cache value key' },
        { contentId: 'redis:redis-set', textContent: 'redis-set An older description key' },
      ]);

      await saveToolsAsVectorEmbeddings('redis', [getTool, setTool] as any, { partial: true });

      expect(savedToolIds()).toEqual(['redis:redis-set']);
      expect(mockVectorRepository.deleteStaleToolEmbeddings).not.toHaveBeenCalled();
    });

    it('writes nothing when every listed tool and the server row are current', async () => {
      mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
        { contentId: 'redis:redis-get', textContent: 'redis-get Get a cache value key' },
        // A tool only another user sees: not listed here, and left alone
        { contentId: 'redis:redis-flush', textContent: 'redis-flush Flush the cache' },
      ]);

      await saveToolsAsVectorEmbeddings('redis', [getTool] as any, { partial: true });

      expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
      expect(mockVectorRepository.deleteStaleToolEmbeddings).not.toHaveBeenCalled();
    });

    it('still writes a missing server row when every tool is current', async () => {
      mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
        { contentId: 'redis:redis-get', textContent: 'redis-get Get a cache value key' },
      ]);
      mockVectorRepository.findEmbeddingStatus.mockResolvedValue(null);

      await saveToolsAsVectorEmbeddings('redis', [getTool] as any, { partial: true });

      expect(savedToolIds()).toEqual([]);
      expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
        'server',
        'redis',
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
        'text-embedding-3-small',
      );
    });

    it('saves only the server row when its tags changed and tools are current', async () => {
      mockFindServerById.mockResolvedValue({
        name: 'redis',
        description: 'Fast in-memory data store and cache',
        tags: [' Cache ', 'cache', 'db'],
      });
      mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
        { contentId: 'redis:redis-get', textContent: 'redis-get Get a cache value key' },
      ]);

      await saveToolsAsVectorEmbeddings('redis', [getTool] as any, { partial: true });

      expect(savedToolIds()).toEqual([]);
      expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(1);
      expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
        'server',
        'redis',
        'redis Fast in-memory data store and cache Cache db',
        expect.any(Array),
        {
          serverName: 'redis',
          description: 'Fast in-memory data store and cache',
          tags: ['Cache', 'db'],
        },
        'text-embedding-3-small',
      );
    });

    it('refreshes only the server row for an empty metadata-only partial update', async () => {
      const fullResyncSpy = jest.fn();
      registerFullResyncRequester(fullResyncSpy);
      try {
        mockFindServerById.mockResolvedValue({
          name: 'redis',
          description: 'Fast in-memory data store and cache',
          tags: ['db'],
        });
        let recordCheckAttempts = 0;
        const querySpy = jest.fn(async (sql: string) => {
          if (sql.includes('format_type')) {
            return [{ formatted_type: 'vector(100)', atttypmod: 100 }];
          }
          if (sql.includes('SELECT atttypmod as dimensions')) {
            return [{ dimensions: 100 }];
          }
          if (sql.includes('GROUP BY dimensions, model')) {
            recordCheckAttempts += 1;
            return [{ dimensions: 100, model: 'text-embedding-3-small', count: 1 }];
          }
          return [];
        });
        mockGetAppDataSource.mockReturnValue({
          isInitialized: true,
          query: querySpy,
        });

        await saveToolsAsVectorEmbeddings('redis', [], {
          partial: true,
          serverMetadataOnly: true,
        });

        expect(recordCheckAttempts).toBe(1);
        expect(fullResyncSpy).not.toHaveBeenCalled();
        expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(1);
        expect(mockVectorRepository.saveEmbedding.mock.calls[0][0]).toBe('server');
        expect(mockVectorRepository.deleteByServerName).not.toHaveBeenCalled();
        expect(mockVectorRepository.deleteStaleToolEmbeddings).not.toHaveBeenCalled();
        expect(
          querySpy.mock.calls
            .map(([sql]) => String(sql))
            .some((sql) =>
              /DELETE FROM vector_embeddings|DROP INDEX|ALTER TABLE|CREATE INDEX/i.test(sql),
            ),
        ).toBe(false);
      } finally {
        registerFullResyncRequester(null);
      }
    });

    it('skips an empty metadata-only partial update when the server row is current', async () => {
      await saveToolsAsVectorEmbeddings('redis', [], {
        partial: true,
        serverMetadataOnly: true,
      });

      expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
    });

    it('leaves existing embeddings intact and keeps metadata-only refresh pending without triggering full resync on dimension mismatch', async () => {
      const fullResyncSpy = jest.fn();
      registerFullResyncRequester(fullResyncSpy);
      try {
        mockGetSmartRoutingConfig.mockResolvedValue({
          enabled: true,
          dbUrl: 'postgres://localhost/test',
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small',
          llmProviderBaseUrl: 'https://partial-dimension-mismatch.example.com/v1',
          llmProviderApiKey: 'sk-test',
        });
        mockEmbeddingCreate.mockResolvedValue({
          data: [{ embedding: new Array(64).fill(0.1) }],
        });
        mockFindServerById.mockResolvedValue({
          name: 'redis',
          description: 'Fast in-memory data store and cache',
          tags: ['db'],
        });
        let recordCheckAttempts = 0;
        const querySpy = jest.fn(async (sql: string) => {
          if (sql.includes('format_type')) {
            return [{ formatted_type: 'vector(100)', atttypmod: 100 }];
          }
          if (sql.includes('SELECT atttypmod as dimensions')) {
            return [{ dimensions: 100 }];
          }
          if (sql.includes('GROUP BY dimensions, model')) {
            recordCheckAttempts += 1;
            return [{ dimensions: 100, model: 'text-embedding-3-small', count: 5 }];
          }
          return [];
        });
        mockGetAppDataSource.mockReturnValue({
          isInitialized: true,
          query: querySpy,
        });

        await saveToolsAsVectorEmbeddings('redis', [], {
          partial: true,
          serverMetadataOnly: true,
        });

        expect(recordCheckAttempts).toBe(1);
        expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
        expect(fullResyncSpy).not.toHaveBeenCalled();
        expect(
          querySpy.mock.calls
            .map(([sql]) => String(sql))
            .some((sql) => /DELETE FROM vector_embeddings|DROP INDEX|ALTER TABLE|CREATE INDEX/i.test(sql)),
        ).toBe(false);

        // Also cover partial update when listed tools are current (staleTools = []) and dimensions differ.
        mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
          { contentId: 'redis:redis-get', textContent: 'redis-get Get a cache value key' },
        ]);
        await saveToolsAsVectorEmbeddings('redis', [getTool] as any, { partial: true });

        expect(recordCheckAttempts).toBe(2);
        expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
        expect(fullResyncSpy).not.toHaveBeenCalled();
        expect(
          querySpy.mock.calls
            .map(([sql]) => String(sql))
            .some((sql) => /DELETE FROM vector_embeddings|DROP INDEX|ALTER TABLE|CREATE INDEX/i.test(sql)),
        ).toBe(false);

        // Transient probe failure on an untyped column must abort without clearing rows or triggering full resync.
        let untypedRecordCheckAttempts = 0;
        const untypedQuerySpy = jest.fn(async (sql: string) => {
          if (sql.includes('format_type')) {
            return [{ atttypmod: -1, formatted_type: 'vector' }];
          }
          if (sql.includes('SELECT atttypmod as dimensions')) {
            return [{ dimensions: -1 }];
          }
          if (sql.includes('GROUP BY dimensions, model')) {
            untypedRecordCheckAttempts += 1;
            throw new Error('transient probe failure');
          }
          return [];
        });
        mockGetAppDataSource.mockReturnValue({
          isInitialized: true,
          query: untypedQuerySpy,
        });

        await expect(
          saveToolsAsVectorEmbeddings('redis', [], {
            partial: true,
            serverMetadataOnly: true,
          }),
        ).rejects.toThrow('transient probe failure');

        expect(untypedRecordCheckAttempts).toBe(1);
        expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
        expect(fullResyncSpy).not.toHaveBeenCalled();
        expect(
          untypedQuerySpy.mock.calls
            .map(([sql]) => String(sql))
            .some((sql) =>
              /DELETE FROM vector_embeddings|DROP INDEX|ALTER TABLE|CREATE INDEX/i.test(sql),
            ),
        ).toBe(false);
      } finally {
        registerFullResyncRequester(null);
      }
    });

    it('initializes vector dimensions once when metadata-only refresh runs against an empty untyped index', async () => {
      const fullResyncSpy = jest.fn();
      registerFullResyncRequester(fullResyncSpy);
      try {
        mockGetSmartRoutingConfig.mockResolvedValue({
          enabled: true,
          dbUrl: 'postgres://localhost/test',
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small',
          llmProviderBaseUrl: 'https://empty-untyped-metadata.example.com/v1',
          llmProviderApiKey: 'sk-test',
        });
        mockEmbeddingCreate.mockResolvedValue({
          data: [{ embedding: new Array(64).fill(0.1) }],
        });
        mockFindServerById.mockResolvedValue({
          name: 'redis',
          description: 'Fast in-memory data store and cache',
          tags: ['db'],
        });
        let recordCheckAttempts = 0;
        const querySpy = jest.fn(async (sql: string) => {
          if (sql.includes('format_type')) {
            return [{ atttypmod: -1, formatted_type: 'vector' }];
          }
          if (sql.includes('SELECT atttypmod as dimensions')) {
            return [{ dimensions: -1 }];
          }
          if (sql.includes('GROUP BY dimensions, model')) {
            recordCheckAttempts += 1;
            return [];
          }
          return [];
        });
        mockGetAppDataSource.mockReturnValue({
          isInitialized: true,
          query: querySpy,
        });

        await saveToolsAsVectorEmbeddings('redis', [], {
          partial: true,
          serverMetadataOnly: true,
        });

        expect(recordCheckAttempts).toBe(1);
        expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(1);
        expect(mockVectorRepository.saveEmbedding.mock.calls[0][0]).toBe('server');
        expect(fullResyncSpy).not.toHaveBeenCalled();
        const sqlCalls = querySpy.mock.calls.map(([sql]) => String(sql));
        expect(sqlCalls.some((sql) => /DELETE FROM vector_embeddings/i.test(sql))).toBe(false);
        expect(sqlCalls.some((sql) => /ALTER TABLE/i.test(sql))).toBe(true);
        expect(sqlCalls.some((sql) => /CREATE INDEX/i.test(sql))).toBe(true);
      } finally {
        registerFullResyncRequester(null);
      }
    });

    it('verifies vector dimensions during full resync even on matching skip-checks and retries deferred metadata refreshes', async () => {
      const fullResyncSpy = jest.fn();
      registerFullResyncRequester(fullResyncSpy);
      try {
        const liveTool = {
          name: 'live::ping',
          description: 'Ping',
          inputSchema: { type: 'object', properties: {} },
        };
        mockGetSmartRoutingConfig.mockResolvedValue({
          enabled: true,
          dbUrl: 'postgres://localhost/test',
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small',
          embeddingDimensions: 64,
          llmProviderBaseUrl: 'https://same-model-dim-change.example.com/v1',
          llmProviderApiKey: 'sk-test',
        });
        mockEmbeddingCreate.mockResolvedValue({
          data: [{ embedding: new Array(64).fill(0.1) }],
        });
        mockFindServerById.mockImplementation(async (name: string) => {
          if (name === 'idle-srv') {
            return { name: 'idle-srv', description: 'Idle server', tags: ['ops'] };
          }
          if (name === 'live-srv') {
            return { name: 'live-srv', description: 'Live server' };
          }
          if (name === 'personal-srv' || name === 'personal-route') {
            return { name, description: 'Personal' };
          }
          return null;
        });

        let dbDimensions = 100;
        let rowsCleared = false;
        const querySpy = jest.fn(async (sql: string) => {
          if (sql.includes('format_type')) {
            return [{ formatted_type: `vector(${dbDimensions})`, atttypmod: dbDimensions }];
          }
          if (sql.includes('SELECT atttypmod as dimensions')) {
            return [{ dimensions: dbDimensions }];
          }
          if (sql.includes('GROUP BY dimensions, model')) {
            return rowsCleared
              ? []
              : [{ dimensions: dbDimensions, model: 'text-embedding-3-small', count: 5 }];
          }
          if (sql.includes('DELETE FROM vector_embeddings')) {
            rowsCleared = true;
            return [];
          }
          if (/ALTER TABLE\s+vector_embeddings/i.test(sql)) {
            dbDimensions = 64;
            return [];
          }
          return [];
        });
        mockGetAppDataSource.mockReturnValue({
          isInitialized: true,
          query: querySpy,
        });

        mockVectorRepository.countByServerNameAndModel.mockImplementation(
          async (serverName: string) => (serverName === 'live-srv' && !rowsCleared ? 1 : 0),
        );
        mockVectorRepository.getToolIdentityByServerNameAndModel.mockImplementation(
          async (serverName: string) =>
            serverName === 'live-srv' && !rowsCleared
              ? [
                  {
                    contentId: 'live-srv:live::ping',
                    toolSetHash: buildToolSetHash([liveTool]),
                    textContent: 'live::ping Ping',
                  },
                ]
              : [],
        );
        mockVectorRepository.findEmbeddingStatus.mockImplementation(
          async (_contentType: string, id: string) => {
            if (rowsCleared) return null;
            if (id === 'live-srv') {
              return {
                model: 'text-embedding-3-small',
                text_content: buildServerSearchableText('live-srv', 'Live server'),
                hasEmbedding: true,
              };
            }
            if (id === 'idle-srv') {
              return {
                model: 'text-embedding-3-small',
                text_content: 'idle-srv Idle server old',
                hasEmbedding: true,
              };
            }
            return null;
          },
        );

        await saveToolsAsVectorEmbeddings('idle-srv', [], {
          partial: true,
          serverMetadataOnly: true,
        });

        expect(fullResyncSpy).not.toHaveBeenCalled();
        expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();

        mockGetServersInfo.mockResolvedValue([
          { name: 'live-srv', status: 'connected', tools: [liveTool] },
          { name: 'idle-srv', status: 'disconnected', tools: [] },
          {
            // Both shown with one user's tools, so neither may be written from here.
            name: 'personal-srv',
            status: 'connected',
            tools: [liveTool],
            config: { credentialTemplate: [{ target: 'headers', name: 'X-Key' }] },
          },
          {
            name: 'personal-route',
            status: 'connected',
            tools: [liveTool],
            config: { type: 'route', route: { primary: 'personal-srv', members: {} } },
          },
        ]);

        mockResyncCredentialServers.mockClear();
        await syncAllServerToolsEmbeddings();

        expect(mockResyncCredentialServers).toHaveBeenCalledTimes(1);
        const sqlCalls = querySpy.mock.calls.map(([sql]) => String(sql));
        expect(sqlCalls.some((sql) => /DELETE FROM vector_embeddings/i.test(sql))).toBe(true);
        expect(
          sqlCalls.some((sql) => /ALTER COLUMN embedding TYPE vector\(64\)/i.test(sql)),
        ).toBe(true);
        expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(3);
        expect(
          mockVectorRepository.saveEmbedding.mock.calls.every((call) => call[3].length === 64),
        ).toBe(true);
        expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
          'tool',
          'live-srv:live::ping',
          expect.any(String),
          expect.any(Array),
          expect.objectContaining({ serverName: 'live-srv', toolName: 'live::ping' }),
          'text-embedding-3-small',
        );
        expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
          'server',
          'idle-srv',
          'idle-srv Idle server ops',
          expect.any(Array),
          {
            serverName: 'idle-srv',
            description: 'Idle server',
            tags: ['ops'],
          },
          'text-embedding-3-small',
        );
        expect(fullResyncSpy).not.toHaveBeenCalled();
      } finally {
        registerFullResyncRequester(null);
      }
    });

    it('retains deferred metadata refreshes without looping when full resync has no connected servers', async () => {
      const fullResyncSpy = jest.fn();
      registerFullResyncRequester(fullResyncSpy);
      try {
        const liveTool = {
          name: 'live::ping',
          description: 'Ping',
          inputSchema: { type: 'object', properties: {} },
        };
        mockGetSmartRoutingConfig.mockResolvedValue({
          enabled: true,
          dbUrl: 'postgres://localhost/test',
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small',
          embeddingDimensions: 64,
          llmProviderBaseUrl: 'https://no-connected-resync.example.com/v1',
          llmProviderApiKey: 'sk-test',
        });
        mockEmbeddingCreate.mockResolvedValue({
          data: [{ embedding: new Array(64).fill(0.1) }],
        });
        mockFindServerById.mockImplementation(async (name: string) => {
          if (name === 'idle-srv') {
            return { name: 'idle-srv', description: 'Idle server', tags: ['ops'] };
          }
          if (name === 'live-srv') {
            return { name: 'live-srv', description: 'Live server' };
          }
          return null;
        });

        let dbDimensions = 100;
        let rowsCleared = false;
        const querySpy = jest.fn(async (sql: string) => {
          if (sql.includes('format_type')) {
            return [{ formatted_type: `vector(${dbDimensions})`, atttypmod: dbDimensions }];
          }
          if (sql.includes('SELECT atttypmod as dimensions')) {
            return [{ dimensions: dbDimensions }];
          }
          if (sql.includes('GROUP BY dimensions, model')) {
            return rowsCleared
              ? []
              : [{ dimensions: dbDimensions, model: 'text-embedding-3-small', count: 5 }];
          }
          if (sql.includes('DELETE FROM vector_embeddings')) {
            rowsCleared = true;
            return [];
          }
          if (/ALTER TABLE\s+vector_embeddings/i.test(sql)) {
            dbDimensions = 64;
            return [];
          }
          return [];
        });
        mockGetAppDataSource.mockReturnValue({
          isInitialized: true,
          query: querySpy,
        });

        mockVectorRepository.countByServerNameAndModel.mockImplementation(
          async (serverName: string) => (serverName === 'live-srv' && !rowsCleared ? 1 : 0),
        );
        mockVectorRepository.getToolIdentityByServerNameAndModel.mockImplementation(
          async (serverName: string) =>
            serverName === 'live-srv' && !rowsCleared
              ? [
                  {
                    contentId: 'live-srv:live::ping',
                    toolSetHash: buildToolSetHash([liveTool]),
                    textContent: 'live::ping Ping',
                  },
                ]
              : [],
        );
        mockVectorRepository.findEmbeddingStatus.mockImplementation(
          async (_contentType: string, id: string) => {
            if (rowsCleared) return null;
            if (id === 'live-srv') {
              return {
                model: 'text-embedding-3-small',
                text_content: buildServerSearchableText('live-srv', 'Live server'),
                hasEmbedding: true,
              };
            }
            return null;
          },
        );

        await saveToolsAsVectorEmbeddings('idle-srv', [], {
          partial: true,
          serverMetadataOnly: true,
        });
        expect(fullResyncSpy).not.toHaveBeenCalled();

        // 1. Zero connected servers: no DDL/writes, no loop, deferred refresh retained.
        mockGetServersInfo.mockResolvedValue([
          { name: 'idle-srv', status: 'disconnected', tools: [] },
        ]);
        mockResyncCredentialServers.mockClear();
        await syncAllServerToolsEmbeddings();

        expect(mockResyncCredentialServers).not.toHaveBeenCalled();
        const noConnectedSql = querySpy.mock.calls.map(([sql]) => String(sql));
        expect(
          noConnectedSql.some((sql) =>
            /DELETE FROM vector_embeddings|DROP INDEX|ALTER TABLE|CREATE INDEX/i.test(sql),
          ),
        ).toBe(false);
        expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
        expect(fullResyncSpy).not.toHaveBeenCalled();

        // 2. Live server connects and migrates 100 -> 64, but idle-srv retry hits a transient write failure.
        let failIdleWriteOnce = true;
        mockVectorRepository.saveEmbedding.mockImplementation(
          async (contentType: string, contentId: string) => {
            if (failIdleWriteOnce && contentType === 'server' && contentId === 'idle-srv') {
              failIdleWriteOnce = false;
              throw new Error('transient metadata write error');
            }
            return {};
          },
        );
        mockGetServersInfo.mockResolvedValue([
          { name: 'live-srv', status: 'connected', tools: [liveTool] },
          { name: 'idle-srv', status: 'disconnected', tools: [] },
        ]);
        await syncAllServerToolsEmbeddings();

        expect(
          mockVectorRepository.saveEmbedding.mock.calls.filter(
            ([contentType, contentId]) => contentType === 'server' && contentId === 'idle-srv',
          ),
        ).toHaveLength(1);
        expect(fullResyncSpy).not.toHaveBeenCalled();

        // 3. Subsequent healthy full resync retries the retained idle-srv metadata refresh and persists it.
        await syncAllServerToolsEmbeddings();

        expect(mockVectorRepository.saveEmbedding).toHaveBeenLastCalledWith(
          'server',
          'idle-srv',
          'idle-srv Idle server ops',
          expect.any(Array),
          {
            serverName: 'idle-srv',
            description: 'Idle server',
            tags: ['ops'],
          },
          'text-embedding-3-small',
        );
        expect(fullResyncSpy).not.toHaveBeenCalled();
      } finally {
        mockVectorRepository.saveEmbedding.mockResolvedValue({});
        registerFullResyncRequester(null);
      }
    });
  });

  describe('buildServerSearchableText', () => {
    it('appends normalized tags and stays unchanged without tags', () => {
      expect(buildServerSearchableText('redis', 'Cache', [' db ', 'DB', 'prod'])).toBe(
        'redis Cache db prod',
      );
      expect(buildServerSearchableText('redis', 'Cache')).toBe('redis Cache');
      expect(buildServerSearchableText('redis', null, [])).toBe('redis');
    });
  });

  it('removes exactly the named tool rows of a server', async () => {
    mockVectorRepository.deleteToolEmbeddingsByContentIds.mockResolvedValue(1);

    await removeToolEmbeddings('redis', ['redis-set']);
    await removeToolEmbeddings('redis', []);

    expect(mockVectorRepository.deleteToolEmbeddingsByContentIds).toHaveBeenCalledTimes(1);
    expect(mockVectorRepository.deleteToolEmbeddingsByContentIds).toHaveBeenCalledWith([
      'redis:redis-set',
    ]);
    expect(mockVectorRepository.deleteByServerName).not.toHaveBeenCalled();
  });

  it('does not remove server embeddings for an empty partial update', async () => {
    await saveToolsAsVectorEmbeddings('redis', [], { partial: true });
    expect(mockVectorRepository.deleteByServerName).not.toHaveBeenCalled();
    expect(mockVectorRepository.deleteStaleToolEmbeddings).not.toHaveBeenCalled();
  });

  it('uses configured dimensions, the Dashboard API key, and normalized provider output', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'openai',
      embeddingEncodingFormat: 'float',
      embeddingDimensions: 2,
      embeddingModel: 'text-embedding-3-small',
      llmProviderBaseUrl: 'https://api.example.com/v1',
      llmProviderApiKey: 'sk-from-dashboard',
    });
    mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [3, 4] }] });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: jest.fn(async (sql: string) => {
        if (sql.includes('format_type')) {
          return [{ formatted_type: 'vector(2)', atttypmod: 2 }];
        }
        if (sql.includes('SELECT atttypmod as dimensions')) {
          return [{ dimensions: 2 }];
        }
        if (sql.includes('GROUP BY dimensions, model')) {
          return [{ dimensions: 2, model: 'text-embedding-3-small', count: 1 }];
        }
        return [];
      }),
    });

    await saveToolsAsVectorEmbeddings('redis', [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: {},
      } as any,
    ]);

    expect(mockOpenAIConstructor).toHaveBeenCalledWith({
      apiKey: 'sk-from-dashboard',
      baseURL: 'https://api.example.com/v1',
    });
    expect(mockEmbeddingCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'text-embedding-3-small',
        dimensions: 2,
        encoding_format: 'float',
      }),
    );
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'tool',
      'redis:redis-get',
      expect.any(String),
      [0.6, 0.8],
      expect.any(Object),
      'text-embedding-3-small',
    );
  });

  it('does not forward dimensions to non-MRL models (issue #1131)', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'openai',
      embeddingEncodingFormat: 'float',
      embeddingDimensions: 2560,
      embeddingModel: 'Qwen3-Embedding-4B',
      llmProviderBaseUrl: 'https://embeddings.example.com/v1',
      llmProviderApiKey: 'sk-from-dashboard',
    });
    mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [1, 2, 3] }] });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: jest.fn(async (sql: string) => {
        if (sql.includes('format_type')) {
          return [{ formatted_type: 'vector(3)', atttypmod: 3 }];
        }
        if (sql.includes('SELECT atttypmod as dimensions')) {
          return [{ dimensions: 3 }];
        }
        if (sql.includes('GROUP BY dimensions, model')) {
          return [{ dimensions: 3, model: 'Qwen3-Embedding-4B', count: 1 }];
        }
        return [];
      }),
    });

    await saveToolsAsVectorEmbeddings('redis', [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: {},
      } as any,
    ]);

    const createArgs = mockEmbeddingCreate.mock.calls[0][0];
    expect(createArgs).toMatchObject({
      model: 'Qwen3-Embedding-4B',
      encoding_format: 'float',
    });
    // Non-MRL models reject the `dimensions` parameter outright; it must not be sent.
    expect(createArgs).not.toHaveProperty('dimensions');
  });

  it('forwards dimensions for non-MRL models when embeddingDimensionsApiPassthrough is enabled', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'openai',
      embeddingEncodingFormat: 'float',
      embeddingDimensions: 2560,
      embeddingDimensionsApiPassthrough: true,
      embeddingModel: 'Qwen3-Embedding-4B',
      llmProviderBaseUrl: 'https://embeddings.example.com/v1',
      llmProviderApiKey: 'sk-from-dashboard',
    });
    mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [1, 2, 3] }] });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: jest.fn(async (sql: string) => {
        if (sql.includes('format_type')) {
          return [{ formatted_type: 'vector(3)', atttypmod: 3 }];
        }
        if (sql.includes('SELECT atttypmod as dimensions')) {
          return [{ dimensions: 3 }];
        }
        if (sql.includes('GROUP BY dimensions, model')) {
          return [{ dimensions: 3, model: 'Qwen3-Embedding-4B', count: 1 }];
        }
        return [];
      }),
    });

    await saveToolsAsVectorEmbeddings('redis', [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: {},
      } as any,
    ]);

    expect(mockEmbeddingCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'Qwen3-Embedding-4B',
        dimensions: 2560,
      }),
    );
  });

  it('forwards dimensions on the Azure path for MRL models (issue #1131)', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'azure_openai',
      embeddingDimensions: 768,
      llmProviderApiKey: 'sk-for-truncation',
      azureOpenaiEndpoint: 'https://example.openai.azure.com',
      azureOpenaiApiKey: 'azure-key',
      azureOpenaiApiVersion: '2024-02-15-preview',
      azureOpenaiEmbeddingDeployment: 'my-embedding',
      azureOpenaiEmbeddingModel: 'text-embedding-3-small',
    });
    mockAxiosPost.mockResolvedValue({ data: { data: [{ embedding: [1, 2, 3] }] } });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: jest.fn(async (sql: string) => {
        if (sql.includes('format_type')) {
          return [{ formatted_type: 'vector(3)', atttypmod: 3 }];
        }
        if (sql.includes('SELECT atttypmod as dimensions')) {
          return [{ dimensions: 3 }];
        }
        if (sql.includes('GROUP BY dimensions, model')) {
          return [{ dimensions: 3, model: 'text-embedding-3-small', count: 1 }];
        }
        return [];
      }),
    });

    await saveToolsAsVectorEmbeddings('redis', [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: {},
      } as any,
    ]);

    expect(mockAxiosPost.mock.calls[0][1]).toMatchObject({ dimensions: 768 });
  });

  it('sets a request timeout on the Azure embedding call', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'azure_openai',
      embeddingDimensions: 768,
      llmProviderApiKey: 'sk-for-truncation',
      azureOpenaiEndpoint: 'https://example.openai.azure.com',
      azureOpenaiApiKey: 'azure-key',
      azureOpenaiApiVersion: '2024-02-15-preview',
      azureOpenaiEmbeddingDeployment: 'my-embedding',
      azureOpenaiEmbeddingModel: 'text-embedding-3-small',
    });
    mockAxiosPost.mockResolvedValue({ data: { data: [{ embedding: [1, 2, 3] }] } });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: jest.fn(async (sql: string) => {
        if (sql.includes('format_type')) {
          return [{ formatted_type: 'vector(3)', atttypmod: 3 }];
        }
        if (sql.includes('SELECT atttypmod as dimensions')) {
          return [{ dimensions: 3 }];
        }
        if (sql.includes('GROUP BY dimensions, model')) {
          return [{ dimensions: 3, model: 'text-embedding-3-small', count: 1 }];
        }
        return [];
      }),
    });

    await saveToolsAsVectorEmbeddings('redis', [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: {},
      } as any,
    ]);

    // axios waits forever by default (timeout 0), so a stalled endpoint would hang the sync.
    expect(mockAxiosPost.mock.calls[0][2]).toMatchObject({ timeout: expect.any(Number) });
    expect(mockAxiosPost.mock.calls[0][2].timeout).toBeGreaterThan(0);
  });

  it('does not forward dimensions on the Azure path for non-MRL models (issue #1131)', async () => {
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'azure_openai',
      embeddingDimensions: 2560,
      llmProviderApiKey: 'sk-for-truncation',
      azureOpenaiEndpoint: 'https://example.openai.azure.com',
      azureOpenaiApiKey: 'azure-key',
      azureOpenaiApiVersion: '2024-02-15-preview',
      azureOpenaiEmbeddingDeployment: 'my-embedding',
      azureOpenaiEmbeddingModel: 'Qwen3-Embedding-4B',
    });
    mockAxiosPost.mockResolvedValue({ data: { data: [{ embedding: [1, 2, 3] }] } });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: jest.fn(async (sql: string) => {
        if (sql.includes('format_type')) {
          return [{ formatted_type: 'vector(3)', atttypmod: 3 }];
        }
        if (sql.includes('SELECT atttypmod as dimensions')) {
          return [{ dimensions: 3 }];
        }
        if (sql.includes('GROUP BY dimensions, model')) {
          return [{ dimensions: 3, model: 'Qwen3-Embedding-4B', count: 1 }];
        }
        return [];
      }),
    });

    await saveToolsAsVectorEmbeddings('redis', [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: {},
      } as any,
    ]);

    expect(mockAxiosPost.mock.calls[0][1]).not.toHaveProperty('dimensions');
  });

  it('does not skip syncing when tool embeddings are current but the server embedding is missing', async () => {
    const tools = [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string' },
          },
        },
      } as any,
    ];

    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(1);
    mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
      {
        contentId: 'redis:redis-get',
        toolSetHash: buildToolSetHash(tools),
      },
    ]);
    mockVectorRepository.findEmbeddingStatus.mockResolvedValue(null);
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);

    await saveToolsAsVectorEmbeddings('redis', tools);

    expect(mockVectorRepository.findEmbeddingStatus).toHaveBeenCalledWith('server', 'redis');
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(1);
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'server',
      'redis',
      'redis Fast in-memory data store and cache',
      expect.any(Array),
      expect.objectContaining({
        serverName: 'redis',
      }),
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.deleteStaleToolEmbeddings).not.toHaveBeenCalled();
  });

  it('refreshes only the server embedding on full sync when upgrading a tagged server with unchanged tools', async () => {
    const tools = [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
      {
        name: 'redis-set',
        description: 'Set a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
    ];

    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      llmProviderBaseUrl: 'https://upgrade-tagged-server.example.com/v1',
      llmProviderApiKey: 'sk-test',
    });
    mockEmbeddingCreate.mockResolvedValue({
      data: [{ embedding: new Array(100).fill(0.1) }],
    });
    mockFindServerById.mockResolvedValue({
      name: 'redis',
      description: 'Fast in-memory data store and cache',
      tags: ['cache', 'db'],
    });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(2);
    mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
      { contentId: 'redis:redis-get', toolSetHash: buildToolSetHash(tools) },
      { contentId: 'redis:redis-set', toolSetHash: buildToolSetHash(tools) },
    ]);
    // Pre-upgrade server row does not include tags in text_content
    mockVectorRepository.findEmbeddingStatus.mockResolvedValue({
      model: 'text-embedding-3-small',
      text_content: 'redis Fast in-memory data store and cache',
      hasEmbedding: true,
    });
    mockVectorRepository.saveEmbedding.mockResolvedValue({});

    const queryMock = mockGetAppDataSource().query as jest.Mock;

    await saveToolsAsVectorEmbeddings('redis', tools);

    expect(mockEmbeddingCreate).toHaveBeenCalledTimes(1);
    expect(mockEmbeddingCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        input: 'redis Fast in-memory data store and cache cache db',
      }),
    );
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(1);
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'server',
      'redis',
      'redis Fast in-memory data store and cache cache db',
      expect.any(Array),
      {
        serverName: 'redis',
        description: 'Fast in-memory data store and cache',
        tags: ['cache', 'db'],
      },
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.deleteStaleToolEmbeddings).not.toHaveBeenCalled();
    const executedSql = queryMock.mock.calls.map(([sql]) => String(sql));
    expect(
      executedSql.some((sql) => /ALTER TABLE|DROP INDEX|CREATE INDEX/i.test(sql)),
    ).toBe(false);
  });

  it('regenerates tool embeddings when a server-only refresh detects a vector dimension change', async () => {
    const tools = [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
      {
        name: 'redis-set',
        description: 'Set a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
    ];

    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      llmProviderBaseUrl: 'https://dimension-reset.example.com/v1',
      llmProviderApiKey: 'sk-test',
    });
    // Current DB schema reports 100 dimensions (from beforeEach), while provider returns 64.
    mockEmbeddingCreate.mockResolvedValue({
      data: [{ embedding: new Array(64).fill(0.1) }],
    });
    mockFindServerById.mockResolvedValue({
      name: 'redis',
      description: 'Fast in-memory data store and cache',
      tags: ['cache', 'db'],
    });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(2);
    mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
      { contentId: 'redis:redis-get', toolSetHash: buildToolSetHash(tools) },
      { contentId: 'redis:redis-set', toolSetHash: buildToolSetHash(tools) },
    ]);
    mockVectorRepository.findEmbeddingStatus.mockResolvedValue({
      model: 'text-embedding-3-small',
      text_content: 'redis Fast in-memory data store and cache',
      hasEmbedding: true,
    });
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);

    await saveToolsAsVectorEmbeddings('redis', tools);

    expect(mockEmbeddingCreate).toHaveBeenCalledTimes(3);
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(3);
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'tool',
      'redis:redis-get',
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ serverName: 'redis', toolName: 'redis-get' }),
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'tool',
      'redis:redis-set',
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ serverName: 'redis', toolName: 'redis-set' }),
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'server',
      'redis',
      'redis Fast in-memory data store and cache cache db',
      expect.any(Array),
      {
        serverName: 'redis',
        description: 'Fast in-memory data store and cache',
        tags: ['cache', 'db'],
      },
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.deleteStaleToolEmbeddings).toHaveBeenCalledWith(
      'redis',
      ['redis:redis-get', 'redis:redis-set'],
      'text-embedding-3-small',
    );
  });

  it('regenerates tool embeddings when vector column is untyped and the initial dimension probe fails transiently', async () => {
    const tools = [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
      {
        name: 'redis-set',
        description: 'Set a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
    ];

    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      llmProviderBaseUrl: 'https://transient-probe.example.com/v1',
      llmProviderApiKey: 'sk-test',
    });
    mockEmbeddingCreate.mockResolvedValue({
      data: [{ embedding: new Array(64).fill(0.1) }],
    });
    mockFindServerById.mockResolvedValue({
      name: 'redis',
      description: 'Fast in-memory data store and cache',
      tags: ['cache', 'db'],
    });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(2);
    mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
      { contentId: 'redis:redis-get', toolSetHash: buildToolSetHash(tools) },
      { contentId: 'redis:redis-set', toolSetHash: buildToolSetHash(tools) },
    ]);
    mockVectorRepository.findEmbeddingStatus.mockResolvedValue({
      model: 'text-embedding-3-small',
      text_content: 'redis Fast in-memory data store and cache',
      hasEmbedding: true,
    });
    mockVectorRepository.saveEmbedding.mockResolvedValue({});
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);

    let recordCheckAttempts = 0;
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: jest.fn(async (sql: string) => {
        if (sql.includes('format_type')) {
          return [{ atttypmod: -1, formatted_type: 'vector' }];
        }
        if (sql.includes('SELECT atttypmod as dimensions')) {
          return [{ dimensions: -1 }];
        }
        if (sql.includes('GROUP BY dimensions, model')) {
          recordCheckAttempts += 1;
          if (recordCheckAttempts === 1) {
            throw new Error('transient recordCheck failure');
          }
          return [{ dimensions: 100, model: 'text-embedding-3-small', count: 2 }];
        }
        return [];
      }),
    });

    await saveToolsAsVectorEmbeddings('redis', tools);

    expect(recordCheckAttempts).toBe(2);
    expect(mockEmbeddingCreate).toHaveBeenCalledTimes(3);
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(3);
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'tool',
      'redis:redis-get',
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ serverName: 'redis', toolName: 'redis-get' }),
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'tool',
      'redis:redis-set',
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ serverName: 'redis', toolName: 'redis-set' }),
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'server',
      'redis',
      'redis Fast in-memory data store and cache cache db',
      expect.any(Array),
      {
        serverName: 'redis',
        description: 'Fast in-memory data store and cache',
        tags: ['cache', 'db'],
      },
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.deleteStaleToolEmbeddings).toHaveBeenCalledWith(
      'redis',
      ['redis:redis-get', 'redis:redis-set'],
      'text-embedding-3-small',
    );
  });

  it('skips redundant dimension DDL checks after locked verification passes on an untyped vector column', async () => {
    const tools = [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
      {
        name: 'redis-set',
        description: 'Set a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
    ];

    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      llmProviderBaseUrl: 'https://no-redundant-ddl.example.com/v1',
      llmProviderApiKey: 'sk-test',
    });
    mockEmbeddingCreate.mockResolvedValue({
      data: [{ embedding: new Array(100).fill(0.1) }],
    });
    mockFindServerById.mockResolvedValue({
      name: 'redis',
      description: 'Fast in-memory data store and cache',
      tags: ['cache', 'db'],
    });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(2);
    mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
      { contentId: 'redis:redis-get', toolSetHash: buildToolSetHash(tools) },
      { contentId: 'redis:redis-set', toolSetHash: buildToolSetHash(tools) },
    ]);
    mockVectorRepository.findEmbeddingStatus.mockResolvedValue({
      model: 'text-embedding-3-small',
      text_content: 'redis Fast in-memory data store and cache',
      hasEmbedding: true,
    });
    mockVectorRepository.saveEmbedding.mockResolvedValue({});

    let recordCheckAttempts = 0;
    const querySpy = jest.fn(async (sql: string) => {
      if (sql.includes('format_type')) {
        return [{ atttypmod: -1, formatted_type: 'vector' }];
      }
      if (sql.includes('SELECT atttypmod as dimensions')) {
        return [{ dimensions: -1 }];
      }
      if (sql.includes('GROUP BY dimensions, model')) {
        recordCheckAttempts += 1;
        if (recordCheckAttempts > 2) {
          throw new Error('redundant third dimension query must not execute');
        }
        return [{ dimensions: 100, model: 'text-embedding-3-small', count: 2 }];
      }
      return [];
    });
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: querySpy,
    });

    await saveToolsAsVectorEmbeddings('redis', tools);

    expect(recordCheckAttempts).toBe(2);
    expect(mockEmbeddingCreate).toHaveBeenCalledTimes(1);
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(1);
    expect(mockVectorRepository.saveEmbedding.mock.calls[0][0]).toBe('server');
    expect(mockVectorRepository.deleteStaleToolEmbeddings).not.toHaveBeenCalled();
    const executedSql = querySpy.mock.calls.map(([sql]) => String(sql));
    expect(
      executedSql.some((sql) => /ALTER TABLE|DROP INDEX|CREATE INDEX/i.test(sql)),
    ).toBe(false);
  });

  it('regenerates tool embeddings if locked dimension verification fails after precheck succeeded', async () => {
    const tools = [
      {
        name: 'redis-get',
        description: 'Get a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
      {
        name: 'redis-set',
        description: 'Set a cache value',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
      } as any,
    ];

    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      dbUrl: 'postgres://localhost/test',
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      llmProviderBaseUrl: 'https://locked-check-failure.example.com/v1',
      llmProviderApiKey: 'sk-test',
    });
    mockEmbeddingCreate.mockResolvedValue({
      data: [{ embedding: new Array(100).fill(0.1) }],
    });
    mockFindServerById.mockResolvedValue({
      name: 'redis',
      description: 'Fast in-memory data store and cache',
      tags: ['cache', 'db'],
    });
    mockVectorRepository.countByServerNameAndModel.mockResolvedValue(2);
    mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
      { contentId: 'redis:redis-get', toolSetHash: buildToolSetHash(tools) },
      { contentId: 'redis:redis-set', toolSetHash: buildToolSetHash(tools) },
    ]);
    mockVectorRepository.findEmbeddingStatus.mockResolvedValue({
      model: 'text-embedding-3-small',
      text_content: 'redis Fast in-memory data store and cache',
      hasEmbedding: true,
    });
    const events: string[] = [];
    mockVectorRepository.saveEmbedding.mockImplementation(async () => {
      if (!events.includes('saveEmbedding')) {
        events.push('saveEmbedding');
      }
      return {};
    });
    mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);

    let recordCheckAttempts = 0;
    mockGetAppDataSource.mockReturnValue({
      isInitialized: true,
      query: jest.fn(async (sql: string) => {
        if (sql.includes('format_type')) {
          return [{ atttypmod: -1, formatted_type: 'vector' }];
        }
        if (sql.includes('SELECT atttypmod as dimensions')) {
          return [{ dimensions: -1 }];
        }
        if (sql.includes('GROUP BY dimensions, model')) {
          recordCheckAttempts += 1;
          if (recordCheckAttempts === 2) {
            throw new Error('transient failure under mutation lock');
          }
          if (recordCheckAttempts === 3) {
            return [{ dimensions: 64, model: 'text-embedding-3-small', count: 2 }];
          }
          return [{ dimensions: 100, model: 'text-embedding-3-small', count: 2 }];
        }
        if (/DROP INDEX/i.test(sql)) {
          events.push('DROP INDEX');
        } else if (/ALTER TABLE/i.test(sql)) {
          events.push('ALTER TABLE');
        } else if (/CREATE INDEX/i.test(sql)) {
          events.push('CREATE INDEX');
        }
        return [];
      }),
    });

    await saveToolsAsVectorEmbeddings('redis', tools);

    expect(recordCheckAttempts).toBe(3);
    expect(events).toEqual([
      'DROP INDEX',
      'ALTER TABLE',
      'DROP INDEX',
      'CREATE INDEX',
      'saveEmbedding',
    ]);
    expect(mockEmbeddingCreate).toHaveBeenCalledTimes(3);
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledTimes(3);
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'tool',
      'redis:redis-get',
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ serverName: 'redis', toolName: 'redis-get' }),
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'tool',
      'redis:redis-set',
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ serverName: 'redis', toolName: 'redis-set' }),
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
      'server',
      'redis',
      'redis Fast in-memory data store and cache cache db',
      expect.any(Array),
      {
        serverName: 'redis',
        description: 'Fast in-memory data store and cache',
        tags: ['cache', 'db'],
      },
      'text-embedding-3-small',
    );
    expect(mockVectorRepository.deleteStaleToolEmbeddings).toHaveBeenCalledWith(
      'redis',
      ['redis:redis-get', 'redis:redis-set'],
      'text-embedding-3-small',
    );
  });

  it('removes server-level embeddings with tool embeddings', async () => {
    mockVectorRepository.deleteByServerName.mockResolvedValue(2);

    await removeServerToolEmbeddings('redis');

    expect(mockVectorRepository.deleteByServerName).toHaveBeenCalledWith('redis');
  });

  describe('query embedding cache', () => {
    const openAIConfig = {
      enabled: true,
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      llmProviderBaseUrl: 'https://query-cache.example.com/v1',
      llmProviderApiKey: 'openai-query-cache-test-secret',
    };
    const azureConfig = {
      ...openAIConfig,
      embeddingProvider: 'azure_openai',
      azureOpenaiEndpoint: 'https://query-cache.openai.azure.com',
      azureOpenaiEmbeddingDeployment: 'embeddings',
      azureOpenaiApiVersion: '2024-02-15-preview',
      azureOpenaiEmbeddingModel: 'text-embedding-3-small',
      azureOpenaiApiKey: 'azure-query-cache-test-secret',
    };
    const query = (text = 'find files') => searchToolsByVector(text, 10, 0.3);

    beforeEach(() => {
      mockGetSmartRoutingConfig.mockResolvedValue(openAIConfig);
      mockVectorRepository.searchSimilar.mockResolvedValue([]);
      mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [3, 4] }] });
      mockAxiosPost.mockResolvedValue({ data: { data: [{ embedding: [4, 3] }] } });
    });

    it('reuses the same provider vector across whitespace variants', async () => {
      await query('  find   files ');
      await query();
      await query();

      expect(mockEmbeddingCreate).toHaveBeenCalledTimes(1);
      expect(mockEmbeddingCreate).toHaveBeenCalledWith(
        expect.objectContaining({ input: 'find files' }),
      );
      expect(mockOpenAIConstructor).toHaveBeenCalledTimes(1);
      expect(mockVectorRepository.searchSimilar).toHaveBeenCalledTimes(6);
    });

    it('serves cache hits without waiting for configured provider pacing', async () => {
      await query();
      mockGetSmartRoutingConfig.mockResolvedValue({ ...openAIConfig, basePacingDelayMs: 60_000 });
      const timer = jest.spyOn(global, 'setTimeout').mockImplementation((callback) => {
        callback();
        return {} as ReturnType<typeof setTimeout>;
      });
      try {
        await query();
        expect(timer).not.toHaveBeenCalled();
        expect(mockEmbeddingCreate).toHaveBeenCalledTimes(1);
      } finally {
        timer.mockRestore();
      }
    });

    it('coalesces concurrent queries on an empty cache', async () => {
      await Promise.all([query(), query(), query()]);

      expect(mockEmbeddingCreate).toHaveBeenCalledTimes(1);
      expect(mockVectorRepository.searchSimilar).toHaveBeenCalledTimes(6);
    });

    it('reuses a vector across groups and queries the repository with each group scope', async () => {
      const tools = [
        { serverName: 'files', toolName: 'files::list', id: 'files:files::list' },
        { serverName: 'files', toolName: 'files::delete', id: 'files:files::delete' },
        { serverName: 'backup', toolName: 'backup::find', id: 'backup:backup::find' },
      ];
      mockVectorRepository.searchSimilar.mockImplementation(
        async (
          _embedding: number[],
          limit: number,
          _threshold: number,
          contentTypes: string[],
          serverNames?: string[],
          allowedToolIds?: string[],
        ) => {
          if (!contentTypes.includes('tool')) return [];
          return tools
            .filter(
              ({ serverName, id }) =>
                (!serverNames || serverNames.includes(serverName)) &&
                (!allowedToolIds || allowedToolIds.includes(id)),
            )
            .slice(0, limit)
            .map(({ serverName, toolName }) => ({
              embedding: { metadata: { serverName, toolName }, text_content: toolName },
              similarity: 0.8,
            }));
        },
      );

      const files = await searchToolsByVector(
        'find files',
        5,
        0.3,
        ['files'],
        ['files:files::list'],
      );
      const backups = await searchToolsByVector(
        'find files',
        5,
        0.3,
        ['backup'],
        ['backup:backup::find'],
      );

      expect(files.map(({ toolName }) => toolName)).toEqual(['files::list']);
      expect(backups.map(({ toolName }) => toolName)).toEqual(['backup::find']);
      expect(mockEmbeddingCreate).toHaveBeenCalledTimes(1);
      const vector = [0.6, 0.8];
      expect(mockVectorRepository.searchSimilar.mock.calls).toEqual([
        [vector, 5, 0.3, ['tool'], ['files'], ['files:files::list'], 'text-embedding-3-small'],
        [vector, 50, 0.1, ['server'], ['files'], undefined, 'text-embedding-3-small'],
        [vector, 5, 0.3, ['tool'], ['backup'], ['backup:backup::find'], 'text-embedding-3-small'],
        [vector, 50, 0.1, ['server'], ['backup'], undefined, 'text-embedding-3-small'],
      ]);
    });

    it.each([
      ['embeddingModel', 'text-embedding-3-large'],
      ['embeddingDimensions', 512],
      ['embeddingDimensionsApiPassthrough', true],
      ['embeddingQueryPrefix', 'query: '],
      ['llmProviderBaseUrl', 'https://other-embedding.example.com/v1'],
      ['embeddingMaxTokens', 20],
      ['embeddingEncodingFormat', 'float'],
      ['llmProviderApiKey', 'openai-rotated-test-secret'],
    ])('isolates OpenAI query vectors when %s changes', async (field, value) => {
      await query();
      mockGetSmartRoutingConfig.mockResolvedValue({ ...openAIConfig, [field]: value });
      await query();
      await query();

      expect(mockEmbeddingCreate).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['azureOpenaiEndpoint', 'https://other-embedding.openai.azure.com'],
      ['azureOpenaiEmbeddingDeployment', 'another-deployment'],
      ['azureOpenaiApiVersion', '2025-01-01-preview'],
      ['azureOpenaiEmbeddingModel', 'text-embedding-3-large'],
      ['azureOpenaiApiKey', 'azure-rotated-test-secret'],
      ['embeddingDimensions', 512],
      ['embeddingDimensionsApiPassthrough', true],
      ['embeddingMaxTokens', 20],
    ])('isolates Azure query vectors when %s changes', async (field, value) => {
      mockGetSmartRoutingConfig.mockResolvedValue(azureConfig);
      await query();
      mockGetSmartRoutingConfig.mockResolvedValue({ ...azureConfig, [field]: value });
      await query();
      await query();

      expect(mockAxiosPost).toHaveBeenCalledTimes(2);
      expect(mockEmbeddingCreate).not.toHaveBeenCalled();
    });

    it('isolates providers when the active configuration switches', async () => {
      await query();
      mockGetSmartRoutingConfig.mockResolvedValue(azureConfig);
      await query();
      await query();
      mockGetSmartRoutingConfig.mockResolvedValue(openAIConfig);
      await query();

      expect(mockEmbeddingCreate).toHaveBeenCalledTimes(1);
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
      const toolVectors = mockVectorRepository.searchSimilar.mock.calls
        .filter(([, , , types]) => types.includes('tool'))
        .map(([vector]) => vector);
      expect(toolVectors).toEqual([
        [0.6, 0.8],
        [0.8, 0.6],
        [0.8, 0.6],
        [0.6, 0.8],
      ]);
    });

    it('retries the provider after a failed query', async () => {
      mockEmbeddingCreate.mockRejectedValueOnce({ status: 401 });
      await query();
      expect(mockVectorRepository.searchSimilar).not.toHaveBeenCalled();

      await query();
      await query();
      expect(mockEmbeddingCreate).toHaveBeenCalledTimes(2);
      expect(mockVectorRepository.searchSimilar).toHaveBeenCalledTimes(4);
    });

    it.each([
      ['llmProviderApiKey', openAIConfig, mockEmbeddingCreate],
      ['azureOpenaiApiKey', azureConfig, mockAxiosPost],
      ['azureOpenaiEndpoint', azureConfig, mockAxiosPost],
    ] as const)(
      'bypasses the query cache when %s is missing',
      async (missing, config, providerCall) => {
        const getOrCreate = jest.spyOn(QueryEmbeddingCache.prototype, 'getOrCreate');
        try {
          mockGetSmartRoutingConfig.mockResolvedValue({ ...config, [missing]: '' });
          await query();
          await query();
          expect(getOrCreate).not.toHaveBeenCalled();
          expect(providerCall).not.toHaveBeenCalled();
          expect(mockVectorRepository.searchSimilar.mock.calls[0][0]).toHaveLength(100);

          mockGetSmartRoutingConfig.mockResolvedValue(config);
          await query();
          await query();
          expect(providerCall).toHaveBeenCalledTimes(1);
          expect(mockVectorRepository.searchSimilar.mock.calls[4][0]).toHaveLength(2);
        } finally {
          getOrCreate.mockRestore();
        }
      },
    );

    it('stores credential digests and bounded hashed query keys without retaining long queries', async () => {
      const getOrCreate = jest.spyOn(QueryEmbeddingCache.prototype, 'getOrCreate');
      try {
        const longQueryBase = 'a'.repeat(50_000);
        const longQueryA = `${longQueryBase} alpha`;
        const longQueryB = `${longQueryBase} beta`;

        await query(longQueryA);
        await query(longQueryA);
        await query(longQueryB);

        mockGetSmartRoutingConfig.mockResolvedValue(azureConfig);
        await query(longQueryA);
        await query(longQueryA);

        expect(mockEmbeddingCreate).toHaveBeenCalledTimes(2);
        expect(mockAxiosPost).toHaveBeenCalledTimes(1);

        const keys = getOrCreate.mock.calls.map(([key]) => key);
        expect(keys).toHaveLength(5);
        for (const key of keys) {
          expect(key.length).toBeLessThan(1024);
          expect(key).not.toContain(longQueryBase);
          expect(key).not.toContain(openAIConfig.llmProviderApiKey);
          expect(key).not.toContain(azureConfig.azureOpenaiApiKey);
        }
        const [openAIKeyA, , openAIKeyB, azureKeyA] = keys;
        expect(openAIKeyA).not.toBe(openAIKeyB);
        expect(openAIKeyA).toContain(
          createHash('sha256').update(openAIConfig.llmProviderApiKey).digest('hex'),
        );
        expect(openAIKeyA).toContain(createHash('sha256').update(longQueryA).digest('hex'));
        expect(azureKeyA).toContain(
          createHash('sha256').update(azureConfig.azureOpenaiApiKey).digest('hex'),
        );
        expect(azureKeyA).toContain(createHash('sha256').update(longQueryA).digest('hex'));
      } finally {
        getOrCreate.mockRestore();
      }
    });

    it.each([undefined, [], [NaN], [Infinity], ['3'], 'invalid'])(
      'rejects malformed Azure vectors %j without caching and recovers on the next request',
      async (badEmbedding) => {
        mockGetSmartRoutingConfig.mockResolvedValue(azureConfig);
        mockVectorRepository.searchSimilar.mockClear();
        mockAxiosPost.mockResolvedValueOnce({ data: { data: [{ embedding: badEmbedding }] } });

        await expect(query()).resolves.toEqual([]);
        expect(mockVectorRepository.searchSimilar).not.toHaveBeenCalled();

        await expect(query()).resolves.toEqual([]);
        await expect(query()).resolves.toEqual([]);
        expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        expect(mockVectorRepository.searchSimilar).toHaveBeenCalledTimes(4);
      },
    );

    it('bypasses the cache for document embeddings with the same input as a query', async () => {
      const text = 'redis-get Get a cache value';
      const tools = [{ name: 'redis-get', description: 'Get a cache value', inputSchema: {} }];
      mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
      mockVectorRepository.saveEmbedding.mockResolvedValue({});
      mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);
      mockEmbeddingCreate.mockResolvedValue({
        data: [{ embedding: new Array<number>(100).fill(0.1) }],
      });

      await query(text);
      await saveToolsAsVectorEmbeddings('redis', tools);
      await saveToolsAsVectorEmbeddings('redis', tools);
      await query(text);

      const matchingCalls = mockEmbeddingCreate.mock.calls.filter(
        ([payload]) => payload.input === text,
      );
      expect(matchingCalls).toHaveLength(3);
    });
  });

  describe('embedding encoding negotiation', () => {
    let endpoint = 0;
    beforeEach(() => {
      mockEmbeddingPost.mockReset();
      mockGetSmartRoutingConfig.mockResolvedValue({
        enabled: true,
        embeddingProvider: 'openai',
        embeddingModel: 'text-embedding-3-small',
        llmProviderBaseUrl: `https://encoding-${++endpoint}.example.com/v1`,
        llmProviderApiKey: 'sk-test',
      });
      mockVectorRepository.searchSimilar.mockResolvedValue([]);
      mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [3, 4] }] });
    });
    const query = (text = 'find a tool') => searchToolsByVector(text, 10, 0.3);
    const formats = () =>
      mockEmbeddingCreate.mock.calls.map(([payload]) => payload.encoding_format);
    const rejection = {
      status: 400,
      error: { param: 'encoding_format', message: 'Unsupported encoding_format' },
    };

    it('uses base64 on unknown endpoints without a probe and decodes the actual response', async () => {
      const bytes = Buffer.alloc(8);
      bytes.writeFloatLE(3, 0);
      bytes.writeFloatLE(4, 4);
      mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: bytes.toString('base64') }] });
      await query();
      expect(formats()).toEqual(['base64']);
      expect(mockVectorRepository.searchSimilar).toHaveBeenCalledWith(
        [0.6, 0.8],
        10,
        0.3,
        ['tool'],
        undefined,
        undefined,
        'text-embedding-3-small',
      );
    });

    it('negotiates once for concurrent requests and caches the successful request format', async () => {
      mockEmbeddingCreate.mockRejectedValueOnce(rejection);
      await Promise.all([query(), query('find a server'), query('list all tools')]);
      expect(formats()).toEqual(['base64', 'float', 'float', 'float']);
    });

    it('omits the parameter through the raw endpoint when both encodings are rejected', async () => {
      mockEmbeddingCreate.mockRejectedValue(rejection);
      mockEmbeddingPost.mockResolvedValue({ data: [{ embedding: [3, 4] }] });
      await query();
      await query('find a server');
      expect(formats()).toEqual(['base64', 'float']);
      expect(mockEmbeddingPost).toHaveBeenCalledTimes(2);
      expect(mockEmbeddingPost).toHaveBeenCalledWith('/embeddings', {
        body: expect.not.objectContaining({ encoding_format: expect.anything() }),
      });
    });

    it.each(['llmProviderBaseUrl', 'embeddingModel', 'llmProviderApiKey'])(
      'invalidates negotiation when %s changes',
      async (field) => {
        mockEmbeddingCreate.mockRejectedValueOnce(rejection);
        await query();
        mockGetSmartRoutingConfig.mockResolvedValue({
          ...(await mockGetSmartRoutingConfig()),
          [field]: 'changed',
        });
        await query();
        expect(formats()).toEqual(['base64', 'float', 'base64']);
      },
    );

    it.each(['float', 'base64'])(
      'preserves explicit %s overrides without negotiation',
      async (format) => {
        mockGetSmartRoutingConfig.mockResolvedValue({
          ...(await mockGetSmartRoutingConfig()),
          embeddingEncodingFormat: format,
        });
        mockEmbeddingCreate.mockRejectedValue(rejection);
        await query();
        expect(formats()).toEqual([format]);
        expect(mockEmbeddingPost).not.toHaveBeenCalled();
      },
    );

    it.each([
      { status: 401, message: 'Invalid encoding_format credentials' },
      { status: 400, message: 'Invalid model' },
      {
        status: 400,
        error: { param: 'model', message: 'Invalid model; encoding_format is base64' },
      },
      { status: 400, message: 'encoding_format request failed' },
      { message: 'Network timeout' },
    ])('does not negotiate unrelated errors: %j', async (error) => {
      mockEmbeddingCreate.mockRejectedValue(error);
      await query();
      expect(formats()).toEqual(['base64']);
      expect(mockEmbeddingPost).not.toHaveBeenCalled();
    });

    it.each([undefined, [], [NaN], [Infinity], ['3'], 'invalid!', 'AAAA'])(
      'rejects malformed vectors: %j',
      async (embedding) => {
        mockVectorRepository.searchSimilar.mockClear();
        mockEmbeddingCreate.mockResolvedValueOnce({ data: [{ embedding }] });
        await query();
        expect(mockVectorRepository.searchSimilar).not.toHaveBeenCalled();
        await query();
        expect(formats()).toEqual(['base64', 'base64']);
      },
    );

    it('retries transient failures without changing the encoding', async () => {
      const timer = jest.spyOn(global, 'setTimeout').mockImplementation((callback) => {
        callback();
        return {} as ReturnType<typeof setTimeout>;
      });
      try {
        mockEmbeddingCreate.mockRejectedValueOnce({
          status: 503,
          message: 'Unsupported encoding_format',
        });
        await query();
        expect(formats()).toEqual(['base64', 'base64']);
      } finally {
        timer.mockRestore();
      }
    });

    it('decodes base64 even when the requested format is float', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue({
        ...(await mockGetSmartRoutingConfig()),
        embeddingEncodingFormat: 'float',
      });
      const bytes = Buffer.alloc(8);
      bytes.writeFloatLE(3, 0);
      bytes.writeFloatLE(4, 4);
      mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: bytes.toString('base64') }] });
      await query();
      expect(formats()).toEqual(['float']);
      expect(mockVectorRepository.searchSimilar).toHaveBeenCalledWith(
        [0.6, 0.8],
        10,
        0.3,
        ['tool'],
        undefined,
        undefined,
        'text-embedding-3-small',
      );
    });

    it('does not cache a failed fallback', async () => {
      mockEmbeddingCreate.mockRejectedValueOnce(rejection).mockRejectedValueOnce({ status: 401 });
      await query();
      await query();
      expect(formats()).toEqual(['base64', 'float', 'base64']);
    });

    it('renegotiates a cached format when the provider explicitly rejects it', async () => {
      mockEmbeddingCreate.mockRejectedValueOnce(rejection);
      await query();
      mockEmbeddingCreate.mockRejectedValueOnce(rejection);
      mockEmbeddingPost.mockResolvedValue({ data: [{ embedding: [3, 4] }] });
      await query('find a server');
      expect(formats()).toEqual(['base64', 'float', 'float']);
      expect(mockEmbeddingPost).toHaveBeenCalledTimes(1);
    });
  });

  describe('embedding task prefixes', () => {
    const QUERY_PREFIX = 'task: search result | query: ';
    const DOCUMENT_PREFIX = 'title: none | text: ';
    const tools = [{ name: 'redis-get', description: 'Get a cache value', inputSchema: {} } as any];

    beforeEach(() => {
      mockGetSmartRoutingConfig.mockResolvedValue({
        enabled: true,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'openai',
        embeddingEncodingFormat: 'float',
        embeddingModel: 'text-embedding-3-small',
        llmProviderBaseUrl: 'https://embeddings.example.com/v1',
        llmProviderApiKey: 'sk-test',
        embeddingQueryPrefix: QUERY_PREFIX,
        embeddingDocumentPrefix: DOCUMENT_PREFIX,
      });
      mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(100).fill(0.1) }] });
      mockVectorRepository.saveEmbedding.mockResolvedValue({});
      mockVectorRepository.deleteStaleToolEmbeddings.mockResolvedValue(0);
    });

    const embeddedInputs = () =>
      mockEmbeddingCreate.mock.calls.map((call: any[]) => call[0].input as string);

    it('prepends the query prefix to search queries', async () => {
      mockVectorRepository.searchSimilar.mockResolvedValue([]);

      await searchToolsByVector('read recent   messages', 10, 0.3);

      expect(embeddedInputs()).toEqual([`${QUERY_PREFIX}read recent messages`]);
    });

    it('prepends the document prefix to tool and server documents, but stores the bare text', async () => {
      mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);

      await saveToolsAsVectorEmbeddings('redis', tools);

      expect(embeddedInputs()).toEqual([
        `${DOCUMENT_PREFIX}redis-get Get a cache value`,
        `${DOCUMENT_PREFIX}redis Fast in-memory data store and cache`,
      ]);
      const storedTexts = mockVectorRepository.saveEmbedding.mock.calls.map(
        (call: any[]) => call[2],
      );
      expect(storedTexts).toEqual([
        'redis-get Get a cache value',
        'redis Fast in-memory data store and cache',
      ]);
    });

    it('embeds the raw text when no prefixes are configured', async () => {
      mockGetSmartRoutingConfig.mockResolvedValue({
        ...(await mockGetSmartRoutingConfig()),
        embeddingQueryPrefix: '',
        embeddingDocumentPrefix: '',
      });
      mockVectorRepository.searchSimilar.mockResolvedValue([]);

      await searchToolsByVector('read messages', 10, 0.3);

      expect(embeddedInputs()).toEqual(['read messages']);
    });

    it('re-embeds a server indexed before the document prefix was set', async () => {
      mockVectorRepository.countByServerNameAndModel.mockResolvedValue(1);
      mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
        { contentId: 'redis:redis-get', toolSetHash: buildToolSetHash(tools) },
      ]);
      mockVectorRepository.findEmbeddingStatus.mockResolvedValue({
        model: 'text-embedding-3-small',
        text_content: 'redis Fast in-memory data store and cache',
        hasEmbedding: true,
      });

      await saveToolsAsVectorEmbeddings('redis', tools);

      expect(mockEmbeddingCreate).toHaveBeenCalled();
      expect(mockVectorRepository.saveEmbedding).toHaveBeenCalledWith(
        'tool',
        'redis:redis-get',
        'redis-get Get a cache value',
        expect.any(Array),
        expect.objectContaining({ toolSetHash: buildToolSetHash(tools, DOCUMENT_PREFIX) }),
        'text-embedding-3-small',
      );
    });

    it('skips a server already indexed with the current document prefix', async () => {
      mockVectorRepository.countByServerNameAndModel.mockResolvedValue(1);
      mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
        { contentId: 'redis:redis-get', toolSetHash: buildToolSetHash(tools, DOCUMENT_PREFIX) },
      ]);
      mockVectorRepository.findEmbeddingStatus.mockResolvedValue({
        model: 'text-embedding-3-small',
        text_content: 'redis Fast in-memory data store and cache',
        hasEmbedding: true,
      });

      await saveToolsAsVectorEmbeddings('redis', tools);

      expect(mockEmbeddingCreate).not.toHaveBeenCalled();
      expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
    });

    it('keeps the tool-set hash unchanged when the document prefix is empty', () => {
      expect(buildToolSetHash(tools, '')).toBe(buildToolSetHash(tools));
      expect(buildToolSetHash(tools, DOCUMENT_PREFIX)).not.toBe(buildToolSetHash(tools));
      expect(buildToolSetHash(tools, 'passage: ')).not.toBe(
        buildToolSetHash(tools, DOCUMENT_PREFIX),
      );
    });
  });

  describe('buildToolSetHash (issue #1198)', () => {
    const tool = (overrides: { hasDescriptionOverride?: boolean; description?: string }) => ({
      name: 'redis-get',
      description: overrides.description ?? 'Get a cache value',
      hasDescriptionOverride: overrides.hasDescriptionOverride,
      inputSchema: { type: 'object', properties: {} },
    });

    it('is stable across raw upstream description churn when there is no override', () => {
      const first = buildToolSetHash([tool({ description: 'raw description v1' }) as any]);
      const second = buildToolSetHash([
        tool({ description: 'raw description v2 entirely different' }) as any,
      ]);
      expect(first).toBe(second);
    });

    it('distinguishes an empty override from no override', () => {
      const withoutOverride = buildToolSetHash([tool({}) as any]);
      const emptyOverride = buildToolSetHash([
        tool({ hasDescriptionOverride: true, description: '' }) as any,
      ]);
      expect(emptyOverride).not.toBe(withoutOverride);
    });

    it('changes when an overridden description changes', () => {
      const first = buildToolSetHash([
        tool({ hasDescriptionOverride: true, description: 'SHORT override' }) as any,
      ]);
      const second = buildToolSetHash([
        tool({ hasDescriptionOverride: true, description: 'DIFFERENT override' }) as any,
      ]);
      expect(first).not.toBe(second);
    });

    it('changes when an override is added or removed', () => {
      const withoutOverride = buildToolSetHash([tool({}) as any]);
      const withOverride = buildToolSetHash([
        tool({ hasDescriptionOverride: true, description: 'SHORT override' }) as any,
      ]);
      expect(withoutOverride).not.toBe(withOverride);
    });
  });
  describe('scheduler and provider queue integration', () => {
    it('prevents stale post-delete writes when cleanup runs during paused embedding generation', async () => {
      const { enqueueServerCleanup, enqueueServerSync, waitForIdle } = await import(
        '../../src/services/embeddingSyncScheduler.js'
      );
      const tool = {
        name: 'redis-get',
        description: 'Read a key',
        inputSchema: { type: 'object', properties: {} },
      };
      mockGetSmartRoutingConfig.mockResolvedValue({
        enabled: true,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'openai',
        embeddingModel: 'text-embedding-3-small',
        llmProviderBaseUrl: 'https://scheduler-cleanup.example.com/v1',
        llmProviderApiKey: 'sk-test',
        basePacingDelayMs: 0,
      });
      mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);

      let signalStarted!: () => void;
      let resumeGeneration!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        resumeGeneration = resolve;
      });
      const response = { data: [{ embedding: new Array(100).fill(0.1) }] };
      mockEmbeddingCreate
        .mockImplementationOnce(async () => {
          signalStarted();
          await paused;
          return response;
        })
        .mockResolvedValue(response);

      const syncPromise = enqueueServerSync('redis', [tool]);
      await started;

      // Server is deleted while generation is in flight.
      const cleanupPromise = enqueueServerCleanup('redis');
      resumeGeneration();

      await Promise.all([syncPromise, cleanupPromise]);
      await waitForIdle();

      expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
      expect(mockVectorRepository.deleteByServerName).toHaveBeenCalledWith('redis');
    });

    it('keeps real provider calls serialized through the provider queue barrier', async () => {
      const { enqueueServerSync, waitForIdle } = await import(
        '../../src/services/embeddingSyncScheduler.js'
      );
      mockGetSmartRoutingConfig.mockResolvedValue({
        enabled: true,
        dbUrl: 'postgres://localhost/test',
        embeddingProvider: 'openai',
        embeddingModel: 'text-embedding-3-small',
        llmProviderBaseUrl: 'https://scheduler-provider-queue.example.com/v1',
        llmProviderApiKey: 'sk-test',
        basePacingDelayMs: 0,
      });
      mockVectorRepository.countByServerNameAndModel.mockResolvedValue(0);
      mockVectorRepository.searchSimilar.mockResolvedValue([]);

      let concurrentProviderCalls = 0;
      let maxConcurrentProviderCalls = 0;
      const response = { data: [{ embedding: new Array(100).fill(0.1) }] };

      mockEmbeddingCreate.mockImplementation(async () => {
        concurrentProviderCalls += 1;
        maxConcurrentProviderCalls = Math.max(maxConcurrentProviderCalls, concurrentProviderCalls);
        await new Promise((resolve) => setTimeout(resolve, 10));
        concurrentProviderCalls -= 1;
        return response;
      });

      const tool = {
        name: 'redis-get',
        description: 'Read a key',
        inputSchema: { type: 'object', properties: {} },
      };

      // Run a scheduled sync concurrently with a direct vector search query:
      // both must pass through withEmbeddingQueue so provider calls never overlap.
      await Promise.all([
        enqueueServerSync('redis', [tool]),
        searchToolsByVector('find redis tool', 5, 0.3),
      ]);
      await waitForIdle();

      expect(mockEmbeddingCreate).toHaveBeenCalled();
      expect(maxConcurrentProviderCalls).toBe(1);
    });
  });

  describe('tool-level tags indexing and partial dimension guard', () => {
    it('includes tool tags in buildToolSearchableText and leaves untagged text identical', () => {
      const baseTool = {
        name: 'erp-query',
        description: 'Query orders',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      } as any;
      expect(buildToolSearchableText(baseTool)).toBe('erp-query Query orders id');
      expect(buildToolSearchableText({ ...baseTool, tags: [] })).toBe('erp-query Query orders id');
      expect(
        buildToolSearchableText({
          ...baseTool,
          tags: [' Sales ', 'readonly', 'sales'],
        }),
      ).toBe('erp-query Query orders Sales readonly id');
    });

    it('keeps buildToolSetHash unchanged without tool tags and invalidates when tool tags change', () => {
      const untagged = [
        {
          name: 'erp-query',
          description: 'Query orders',
          inputSchema: { type: 'object', properties: {} },
        },
      ] as any;
      expect(buildToolSetHash([{ ...untagged[0], tags: [] }] as any)).toBe(
        buildToolSetHash(untagged),
      );
      const tagged = [{ ...untagged[0], tags: ['sales', 'readonly'] }] as any;
      expect(buildToolSetHash(tagged)).not.toBe(buildToolSetHash(untagged));
      expect(
        buildToolSetHash([{ ...untagged[0], tags: [' sales ', 'SALES', 'readonly'] }] as any),
      ).toBe(buildToolSetHash(tagged));
    });

    it('re-embeds only the edited tool when partial tool tags change', async () => {
      mockFindServerById.mockResolvedValue({
        name: 'redis',
        description: 'Fast in-memory data store and cache',
      });
      mockVectorRepository.saveEmbedding.mockResolvedValue({});
      mockVectorRepository.findEmbeddingStatus.mockResolvedValue({
        model: 'text-embedding-3-small',
        text_content: 'redis Fast in-memory data store and cache',
        hasEmbedding: true,
      });
      mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
        { contentId: 'redis:redis-get', textContent: 'redis-get Get a cache value readonly' },
        { contentId: 'redis:redis-set', textContent: 'redis-set Set a cache value' },
      ]);

      await saveToolsAsVectorEmbeddings(
        'redis',
        [
          {
            name: 'redis-get',
            description: 'Get a cache value',
            tags: ['readonly', 'cache'],
            inputSchema: { type: 'object', properties: {} },
          } as any,
          {
            name: 'redis-set',
            description: 'Set a cache value',
            inputSchema: { type: 'object', properties: {} },
          } as any,
        ],
        { partial: true },
      );

      const savedToolCalls = mockVectorRepository.saveEmbedding.mock.calls.filter(
        (call) => call[0] === 'tool',
      );
      expect(savedToolCalls).toHaveLength(1);
      expect(savedToolCalls[0]).toEqual([
        'tool',
        'redis:redis-get',
        'redis-get Get a cache value readonly cache',
        expect.any(Array),
        expect.any(Object),
        'text-embedding-3-small',
      ]);
      expect(mockVectorRepository.deleteStaleToolEmbeddings).not.toHaveBeenCalled();
    });

    it('discards partial tool sync without clearing the shared index on dimension mismatch', async () => {
      const fullResyncSpy = jest.fn();
      registerFullResyncRequester(fullResyncSpy);
      try {
        mockGetSmartRoutingConfig.mockResolvedValue({
          enabled: true,
          dbUrl: 'postgres://localhost/test',
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small',
          llmProviderBaseUrl: 'https://partial-tool-dim-mismatch.example.com/v1',
          llmProviderApiKey: 'sk-test',
        });
        mockEmbeddingCreate.mockResolvedValue({
          data: [{ embedding: new Array(64).fill(0.2) }],
        });
        mockFindServerById.mockResolvedValue({
          name: 'redis',
          description: 'Fast in-memory data store and cache',
        });
        mockVectorRepository.findEmbeddingStatus.mockResolvedValue({
          model: 'text-embedding-3-small',
          text_content: 'redis Fast in-memory data store and cache',
          hasEmbedding: true,
        });
        mockVectorRepository.getToolIdentityByServerNameAndModel.mockResolvedValue([
          { contentId: 'redis:redis-get', textContent: 'redis-get Get a cache value' },
        ]);
        const querySpy = jest.fn(async (sql: string) => {
          if (sql.includes('format_type')) {
            return [{ formatted_type: 'vector(100)', atttypmod: 100 }];
          }
          if (sql.includes('SELECT atttypmod as dimensions')) {
            return [{ dimensions: 100 }];
          }
          if (sql.includes('GROUP BY dimensions, model')) {
            return [{ dimensions: 100, model: 'text-embedding-3-small', count: 4 }];
          }
          return [];
        });
        mockGetAppDataSource.mockReturnValue({
          isInitialized: true,
          query: querySpy,
        });

        await saveToolsAsVectorEmbeddings(
          'redis',
          [
            {
              name: 'redis-get',
              description: 'Get a cache value',
              tags: ['readonly'],
              inputSchema: { type: 'object', properties: {} },
            } as any,
          ],
          { partial: true },
        );

        expect(mockVectorRepository.saveEmbedding).not.toHaveBeenCalled();
        expect(fullResyncSpy).not.toHaveBeenCalled();
        expect(
          querySpy.mock.calls
            .map(([sql]) => String(sql))
            .some((sql) =>
              /DELETE FROM vector_embeddings|DROP INDEX|ALTER TABLE|CREATE INDEX/i.test(sql),
            ),
        ).toBe(false);
      } finally {
        registerFullResyncRequester(null);
      }
    });
  });

  it.each([false, true])(
    'paces serialized encoding attempts (transient failure: %s)',
    async (retryFirst) => {
      jest.useFakeTimers();
      jest.setSystemTime(Date.now() + 10000);
      try {
        mockGetSmartRoutingConfig.mockResolvedValue({
          enabled: true,
          embeddingProvider: 'openai',
          embeddingModel: 'text-embedding-3-small',
          llmProviderBaseUrl: `https://paced-encoding-${retryFirst}.example.com/v1`,
          llmProviderApiKey: 'sk-test',
          basePacingDelayMs: 1000,
        });
        const attempts: Array<{ format: string; at: number }> = [];
        mockEmbeddingCreate.mockImplementation(async ({ encoding_format }) => {
          attempts.push({ format: encoding_format, at: Date.now() });
          if (retryFirst && attempts.length === 1) throw { status: 503 };
          throw {
            status: 400,
            error: { param: 'encoding_format', message: 'Unsupported encoding_format' },
          };
        });
        mockEmbeddingPost.mockImplementation(async () => {
          attempts.push({ format: 'default', at: Date.now() });
          return { data: [{ embedding: [3, 4] }] };
        });
        mockVectorRepository.searchSimilar.mockResolvedValue([]);
        const queries = Promise.all([
          searchToolsByVector('first query', 10, 0.3),
          searchToolsByVector('second query', 10, 0.3),
        ]);
        await jest.runAllTimersAsync();
        await queries;
        expect(attempts.map(({ format }) => format)).toEqual([
          ...(retryFirst ? ['base64'] : []),
          'base64',
          'float',
          'default',
          'default',
        ]);
        const intervals = attempts.slice(1).map(({ at }, index) => at - attempts[index].at);
        if (retryFirst) expect(intervals.shift()).toBeGreaterThanOrEqual(4000);
    expect(intervals).toEqual([1000, 1000, 1000]);
      } finally {
        jest.useRealTimers();
      }
    },
  );
});
