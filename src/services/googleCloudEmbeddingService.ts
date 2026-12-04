import { GoogleGenAI } from '@google/genai';

export interface GoogleCloudEmbeddingOptions {
  project: string;
  location: string;
  model: string;
  dimensions?: number;
}

/** Uses ADC, including Workload Identity Federation on GKE; no API key is required. */
export async function generateGoogleCloudEmbedding(
  text: string,
  kind: 'query' | 'document',
  options: GoogleCloudEmbeddingOptions,
): Promise<number[]> {
  if (!options.project || !options.location || !options.model) {
    throw new Error('Google Cloud project, location and embedding model are required');
  }
  const client = new GoogleGenAI({
    vertexai: true,
    project: options.project,
    location: options.location,
  });
  const result = await client.models.embedContent({
    model: options.model,
    contents: text,
    config: {
      taskType: kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
      ...(options.dimensions ? { outputDimensionality: options.dimensions } : {}),
    },
  });
  const values = result.embeddings?.[0]?.values;
  if (
    !values?.length ||
    values.some((value) => !Number.isFinite(value)) ||
    (options.dimensions !== undefined && values.length !== options.dimensions)
  ) {
    throw new Error('Google Cloud Gemini returned an invalid embedding');
  }
  return values;
}
