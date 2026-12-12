export type EmbeddingProvider = 'openai' | 'azure_openai' | 'google_gemini';

export function normalizeEmbeddingProvider(value: unknown): EmbeddingProvider {
  switch (
    String(value || '')
      .trim()
      .toLowerCase()
  ) {
    case 'google_gemini':
      return 'google_gemini';
    case 'azure':
    case 'azure_openai':
      return 'azure_openai';
    default:
      return 'openai';
  }
}
