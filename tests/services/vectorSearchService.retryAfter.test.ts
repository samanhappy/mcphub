// Kept in its own file: a 429 raises the module-level adaptive pacing delay to
// 63 s, which would slow every later embedding test in a shared module registry.

const mockVectorRepository = {
  searchSimilar: jest.fn(),
};
const mockGetSmartRoutingConfig = jest.fn();
const mockEmbeddingCreate = jest.fn();
const mockEmbeddingPost = jest.fn();

jest.mock('../../src/services/googleCloudEmbeddingService.js', () => ({
  generateGoogleCloudEmbedding: jest.fn(),
}));

jest.mock('axios', () => ({
  post: jest.fn(),
}));

jest.mock('../../src/db/index.js', () => ({
  getRepositoryFactory: jest.fn(() => () => mockVectorRepository),
}));

jest.mock('../../src/db/connection.js', () => ({
  getAppDataSource: jest.fn(),
  isDatabaseConnected: jest.fn(),
  initializeDatabase: jest.fn(),
  reconnectDatabase: jest.fn(),
}));

jest.mock('../../src/utils/smartRouting.js', () => ({
  ...jest.requireActual('../../src/utils/smartRouting.js'),
  getSmartRoutingConfig: mockGetSmartRoutingConfig,
}));

jest.mock('../../src/dao/index.js', () => ({
  getServerDao: jest.fn(() => ({ findById: jest.fn() })),
}));

jest.mock('../../src/services/logService.js', () => ({
  __esModule: true,
  default: {
    emitStreamEvent: jest.fn(),
  },
}));

jest.mock('openai', () => ({
  __esModule: true,
  default: class MockOpenAI {
    post = mockEmbeddingPost;
    embeddings = {
      create: mockEmbeddingCreate,
    };
  },
}));

import { searchToolsByVector } from '../../src/services/vectorSearchService.js';

describe('embedding retry with Retry-After', () => {
  let endpoint = 0;

  beforeEach(() => {
    mockEmbeddingCreate.mockReset();
    mockGetSmartRoutingConfig.mockResolvedValue({
      enabled: true,
      embeddingProvider: 'openai',
      embeddingModel: 'text-embedding-3-small',
      llmProviderBaseUrl: `https://retry-after-${++endpoint}.example.com/v1`,
      llmProviderApiKey: 'sk-test',
    });
    mockVectorRepository.searchSimilar.mockResolvedValue([]);
    mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [3, 4] }] });
  });

  const waitsAfterRateLimit = async (headers: unknown): Promise<number[]> => {
    const timer = jest.spyOn(global, 'setTimeout').mockImplementation((callback) => {
      callback();
      return {} as ReturnType<typeof setTimeout>;
    });
    try {
      mockEmbeddingCreate.mockRejectedValueOnce({ status: 429, headers, message: 'Rate limit' });
      await searchToolsByVector('find a tool', 10, 0.3);
      return timer.mock.calls.map(([, ms]) => ms as number);
    } finally {
      timer.mockRestore();
    }
  };

  // openai v5+ errors carry the response headers as a fetch `Headers` object.
  it('waits as long as a Headers object asks', async () => {
    const waits = await waitsAfterRateLimit(new Headers({ 'retry-after': '90' }));

    expect(waits).toContain(90_000);
    expect(mockEmbeddingCreate).toHaveBeenCalledTimes(2);
  });

  it('still reads Retry-After from a plain header record', async () => {
    const waits = await waitsAfterRateLimit({ 'retry-after': '90' });

    expect(waits).toContain(90_000);
    expect(mockEmbeddingCreate).toHaveBeenCalledTimes(2);
  });
});
