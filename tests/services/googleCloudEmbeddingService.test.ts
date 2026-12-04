const mockEmbedContent = jest.fn();
const mockGoogleGenAI = jest.fn();
jest.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { embedContent: mockEmbedContent };
    constructor(config: unknown) {
      mockGoogleGenAI(config);
    }
  },
}));
import { generateGoogleCloudEmbedding } from '../../src/services/googleCloudEmbeddingService.js';

describe('Google Cloud embeddings with ADC', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEmbedContent.mockResolvedValue({ embeddings: [{ values: [0.1, 0.2] }] });
  });
  it.each([
    ['query', 'RETRIEVAL_QUERY'],
    ['document', 'RETRIEVAL_DOCUMENT'],
  ] as const)('uses %s task type without an API key', async (kind, taskType) => {
    const result = await generateGoogleCloudEmbedding('hello', kind, {
      project: 'project-id',
      location: 'us-central1',
      model: 'gemini-embedding-001',
      dimensions: 2,
    });
    expect(mockGoogleGenAI).toHaveBeenCalledWith({
      vertexai: true,
      project: 'project-id',
      location: 'us-central1',
    });
    expect(mockEmbedContent).toHaveBeenCalledWith({
      model: 'gemini-embedding-001',
      contents: 'hello',
      config: { taskType, outputDimensionality: 2 },
    });
    expect(result).toEqual([0.1, 0.2]);
  });
  it('rejects malformed or wrong-dimension output instead of indexing it', async () => {
    mockEmbedContent.mockResolvedValue({ embeddings: [{ values: [0.1] }] });
    await expect(
      generateGoogleCloudEmbedding('hello', 'query', {
        project: 'p',
        location: 'us-central1',
        model: 'm',
        dimensions: 2,
      }),
    ).rejects.toThrow();
  });
  it('surfaces credential/provider failures without returning fallback vectors', async () => {
    mockEmbedContent.mockRejectedValue(new Error('ADC unavailable'));
    await expect(
      generateGoogleCloudEmbedding('hello', 'query', {
        project: 'p',
        location: 'us-central1',
        model: 'm',
      }),
    ).rejects.toThrow('ADC unavailable');
  });
});
