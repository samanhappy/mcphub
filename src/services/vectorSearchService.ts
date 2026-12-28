import { getRepositoryFactory } from '../db/index.js';
import type {
  VectorEmbeddingRepository,
  VectorSearchStatus,
} from '../db/repositories/VectorEmbeddingRepository.js';
import { Tool } from '../types/index.js';
import {
  getAppDataSource,
  isDatabaseConnected,
  initializeDatabase,
  reconnectDatabase,
} from '../db/connection.js';
import { getServerDao } from '../dao/index.js';
import {
  getSmartRoutingConfig,
  persistedEmbeddingModel as resolvePersistedModel,
  type SmartRoutingConfig,
} from '../utils/smartRouting.js';
import {
  hasPersonalAuthentication,
  isRouteOverPersonalPrimary,
} from '../utils/credentialTemplate.js';
import { filterModelVisibleTools } from '../utils/mcpApps.js';
import { normalizeTagList } from '../utils/serverConfigPersistence.js';
import { toFloat32Array } from '../utils/base64.js';
import {
  truncateToTokenLimit,
  truncateWithHeuristic,
  getModelDefaultTokenLimit,
} from '../utils/tokenTruncation.js';
import { safeStringify, summarizeErrorForLogging } from '../utils/serialization.js';
import logService from './logService.js';
import { QueryEmbeddingCache } from './queryEmbeddingCache.js';
import { createHash, scryptSync } from 'node:crypto';
import OpenAI from 'openai';
import axios from 'axios';
import { logger } from '../utils/logger.js';
import { generateGoogleCloudEmbedding } from './googleCloudEmbeddingService.js';

// Stable salt for the toolset cache key derivation. Not secret material — it
// only domain-separates the derivation so identical inputs remain deterministic.
const TOOLSET_HASH_KEY = 'mcphub:toolset-embedding-cache:v1';
const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';
// axios has no timeout by default; bound each Azure embedding request.
const AZURE_EMBEDDING_TIMEOUT_MS = 60_000;
const queryEmbeddingCache = new QueryEmbeddingCache();

/** Clears cached query embeddings and detaches pending loads from the cache. */
export const clearQueryEmbeddingCache = (): void => queryEmbeddingCache.clear();

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const maskApiKey = (apiKey: string): string => {
  if (!apiKey) {
    return 'missing';
  }
  if (apiKey.length <= 10) {
    return `${apiKey.substring(0, 2)}***${apiKey.substring(apiKey.length - 2)}`;
  }
  return `${apiKey.substring(0, 6)}***${apiKey.substring(apiKey.length - 4)}`;
};

const shellEscapeSingleQuotes = (value: string): string => value.replace(/'/g, `'"'"'`);

const buildEmbeddingsDebugCurl = (
  baseURL: string | undefined,
  payload: {
    model: string;
    input: string;
    encoding_format?: 'base64' | 'float';
    dimensions?: number;
  },
): string => {
  const normalizedBaseURL = (baseURL || OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const payloadJson = JSON.stringify(payload);
  return [
    `curl -s -X POST ${normalizedBaseURL}/embeddings`,
    `  -H "Authorization: Bearer <YOUR_API_KEY>"`,
    `  -H "Content-Type: application/json"`,
    `  -d '${shellEscapeSingleQuotes(payloadJson)}'`,
  ].join(' \\\n');
};

/**
 * Normalize provider output before storing it. Cosine similarity only depends
 * on vector direction, and normalizing here keeps custom output dimensions
 * consistent across providers that do not normalize their responses.
 */
const normalizeEmbedding = (embedding: number[]): number[] => {
  const squaredMagnitude = embedding.reduce((sum, value) => sum + value * value, 0);
  if (!Number.isFinite(squaredMagnitude) || squaredMagnitude === 0) {
    return embedding;
  }

  const magnitude = Math.sqrt(squaredMagnitude);
  return embedding.map((value) => value / magnitude);
};

// Get LLM provider configuration from smartRouting settings or fallback to environment variables
const getLlmProviderConfig = async (snapshot?: SmartRoutingConfig) => {
  const smartRoutingConfig = snapshot ?? (await getSmartRoutingConfig());
  return {
    apiKey: smartRoutingConfig.llmProviderApiKey,
    baseURL: smartRoutingConfig.llmProviderBaseUrl,
    embeddingModel: smartRoutingConfig.embeddingModel,
    embeddingDimensions: smartRoutingConfig.embeddingDimensions,
  };
};

const getAzureOpenAIConfig = (smartRoutingConfig: SmartRoutingConfig) => {
  const embeddingModel = smartRoutingConfig.azureOpenaiEmbeddingModel || 'text-embedding-3-small';
  return {
    endpoint: smartRoutingConfig.azureOpenaiEndpoint,
    apiKey: smartRoutingConfig.azureOpenaiApiKey,
    apiVersion: smartRoutingConfig.azureOpenaiApiVersion,
    embeddingDeployment: smartRoutingConfig.azureOpenaiEmbeddingDeployment,
    embeddingModel,
    maxTokens: smartRoutingConfig.embeddingMaxTokens ?? getModelDefaultTokenLimit(embeddingModel),
    dimensions: smartRoutingConfig.embeddingDimensions,
    dimensionsApiPassthrough: smartRoutingConfig.embeddingDimensionsApiPassthrough ?? false,
    tokenizerApiKey: smartRoutingConfig.llmProviderApiKey,
  };
};

const generateAzureOpenAIEmbedding = async (
  text: string,
  azureConfig: ReturnType<typeof getAzureOpenAIConfig>,
): Promise<number[]> => {
  if (!azureConfig.endpoint || !azureConfig.apiKey) {
    throw new Error('Azure OpenAI endpoint/apiKey is not configured');
  }

  if (!azureConfig.apiVersion) {
    throw new Error('Azure OpenAI apiVersion is not configured');
  }

  if (!azureConfig.embeddingDeployment) {
    throw new Error('Azure OpenAI embedding deployment is not configured');
  }

  const endpoint = azureConfig.endpoint.replace(/\/+$/, '');
  const url = `${endpoint}/openai/deployments/${encodeURIComponent(
    azureConfig.embeddingDeployment,
  )}/embeddings?api-version=${encodeURIComponent(azureConfig.apiVersion)}`;

  // Truncate text to the model's token limit before sending to Azure OpenAI.
  // Azure deployment names are arbitrary user-defined identifiers (e.g. "my-embeddings"),
  // not recognizable OpenAI model names. Azure OpenAI uses OpenAI models internally
  // (e.g. text-embedding-3-small) so they share the same cl100k_base BPE tokenizer.
  // Use the dedicated azureOpenaiEmbeddingModel field (the actual underlying OpenAI model name)
  // so that truncation uses the correct token limit and tokenizer family.
  text = await truncateToTokenLimit(
    text,
    azureConfig.maxTokens,
    azureConfig.embeddingModel,
    azureConfig.tokenizerApiKey,
  );

  // Only forward `dimensions` for models known to support it (or when the user
  // explicitly opts into passthrough). Non-MRL deployments reject the parameter
  // outright (issue #1131).
  const forwardDimensions = shouldForwardDimensionsToApi(
    azureConfig.embeddingModel,
    azureConfig.dimensions,
    azureConfig.dimensionsApiPassthrough,
  );

  const response = await axios.post(
    url,
    {
      input: text,
      ...(forwardDimensions && azureConfig.dimensions !== undefined
        ? { dimensions: azureConfig.dimensions }
        : {}),
    },
    {
      headers: {
        'api-key': azureConfig.apiKey,
        'Content-Type': 'application/json',
      },
      timeout: AZURE_EMBEDDING_TIMEOUT_MS,
    },
  );

  const embedding = response?.data?.data?.[0]?.embedding;
  if (
    !Array.isArray(embedding) ||
    !embedding.length ||
    !embedding.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    throw new Error('Azure embeddings response must contain a non-empty array of finite numbers');
  }

  return normalizeEmbedding(embedding);
};

// ============================================================================
// Embedding Model Dimensions
// ============================================================================
// These constants define the vector dimension output for different embedding models.
// When the model changes, the entire vector database may need reindexing.
/** OpenAI text-embedding-3-small model produces 1536-dimensional vectors */
const EMBEDDING_DIMENSIONS_SMALL = 1536;
/** OpenAI text-embedding-3-large model produces 3072-dimensional vectors */
const EMBEDDING_DIMENSIONS_LARGE = 3072;
/** BAAI/bge-m3 model produces 1024-dimensional vectors */
const BGE_DIMENSIONS = 1024;
/** Google Gemini gemini-embedding-001 model produces 3072-dimensional vectors by default */
const GEMINI_EMBEDDING_DIMENSIONS = 3072;
/** Fallback embedding method (used when no API is configured) produces 100-dimensional vectors */
const FALLBACK_DIMENSIONS = 100;

// Successful auto negotiation for the active provider configuration only.
let embeddingEncodingCache: { key: string; format: 'base64' | 'float' | 'default' } | undefined;

// ============================================================================
// Adaptive Pacing Configuration (Rate Limiting)
// ============================================================================
// These constants control the dynamic rate limiting mechanism that prevents
// hitting provider rate limits. Rate limits are typically measured in 1-minute windows (RPM).
// When 403/429 errors occur, the system enters a binary protection mode: pacing jumps
// directly to 63 seconds, stays there while rate-limit responses continue, and resets back
// to the base level after 63 seconds without new 403/429 errors. Retry-After, when present,
// still takes precedence over all local timing decisions.
// DEFAULT: 0 ms. The retry logic (Retry-After header → 63s fallback) already handles
// rate limit recovery automatically. The adaptive pacing then self-calibrates upward
// after each 403/429 and persists for subsequent calls. A non-zero baseline is only
// needed when a provider requires a fixed minimum interval between requests.
/** Initial delay between embedding API calls (ms). Increases on rate-limit errors. */
const SAFE_BASE_PACING_DELAY_MS = 0;
/** Increment to add when pacing delay increases (ms).
 * Set equal to the max delay so the first 403/429 immediately enables full protection. */
const SAFE_PACING_DELAY_STEP_MS = 63 * 1000;
/** Maximum allowed pacing delay between API calls (ms).
 * Set to 63 seconds: 60s RPM window + 3s safety margin. */
const SAFE_MAX_PACING_DELAY_MS = 63 * 1000;
/** Time to wait before allowing pacing delay to reset back to base level (ms).
 * Set to 63 seconds: 60s for the RPM window reset + 3s safety margin.
 * Aligned with how providers measure rate limits (requests per minute).
 * After 63s without new 403/429 errors, the rate limit bucket has fully reset. */
const SAFE_PACING_COOLDOWN_MS = 63 * 1000;

// ============================================================================
// Retry Policy Configuration
// ============================================================================
// These constants define the retry behavior for failed API calls.
// Strategy:
//   403/429 with Retry-After: always honor the server's specified wait, no time budget applied.
//   403/429 without Retry-After: use 63s cooldown per retry, budget-limited to 5 minutes total.
//   503/504: fixed exponential backoff sequence (4s, 8s, 16s, 30s, 60s, 120s, 240s), exactly 7 attempts.
//            No time budget imposed — all 7 attempts will be made regardless of total elapsed time.
/** Maximum total retry time for 403/429 rate-limit retries (ms). */
const MAX_TOTAL_RETRY_TIME_MS = 5 * 60 * 1000; // 5 minutes
/** Fixed exponential backoff wait sequence for 503/504 errors in milliseconds (7 attempts). */
const RETRY_EXPONENTIAL_SEQUENCE_MS = [4000, 8000, 16000, 30000, 60000, 120000, 240000];
/** Random jitter added to each retry delay to prevent thundering herd (ms) */
const RETRY_JITTER_MS = 1000;
/** HTTP status codes that trigger automatic retry (rate limits, server errors) */
const RETRYABLE_STATUS_CODES = new Set([403, 429, 503, 504]);

// ============================================================================
// Runtime State for Pacing and Sync Management
// ============================================================================
// Current adaptive pacing delay between embedding API calls (ms).
// Increases when rate-limit errors occur, decreases after cooldown period.
let adaptivePacingDelayMs = SAFE_BASE_PACING_DELAY_MS;

// Current configured baseline pacing delay between provider-backed embedding calls (ms).
// This can be overridden from Smart Routing settings and may be set to 0.
let configuredBasePacingDelayMs = SAFE_BASE_PACING_DELAY_MS;

// Timestamp (ms) when pacing delay was last increased.
// Used to calculate cooldown before allowing delay to decrease.
let lastPacingIncreaseAt = 0;

// Callback registered by embeddingSyncScheduler to handle full resync requests
// without introducing a circular static import.
let fullResyncRequester: ((reason: string) => void) | null = null;
const deferredServerMetadataRefreshes = new Set<string>();

export const registerFullResyncRequester = (requester: ((reason: string) => void) | null): void => {
  fullResyncRequester = requester;
  if (requester === null) {
    deferredServerMetadataRefreshes.clear();
  }
};

// Timestamp (ms) of the last embedding API call.
// Used to calculate required wait time before next call in the queue.
let lastEmbeddingCallAt = 0;

// Promise chain that serializes all embedding API calls through a single queue.
// Each call waits for the previous one to complete before starting.
// Ensures that adaptive pacing is applied consistently across all parallel sync operations.
let embeddingQueueTail: Promise<void> = Promise.resolve();

const sleep = async (ms: number): Promise<void> => {
  if (ms <= 0) {
    return;
  }

  await new Promise((resolve) => setTimeout(resolve, ms));
};

const withJitter = (baseDelayMs: number): number => {
  return baseDelayMs + Math.floor(Math.random() * RETRY_JITTER_MS);
};

const extractErrorStatus = (error: any): number | undefined => {
  const status = [error?.status, error?.response?.status, error?.cause?.status].find(
    (value) => typeof value === 'number',
  );

  return status as number | undefined;
};

const isRetryableStatus = (status?: number): boolean => {
  return typeof status === 'number' && RETRYABLE_STATUS_CODES.has(status);
};

/**
 * Reads a Retry-After header from either a fetch `Headers` object (openai v5+
 * errors) or a plain header record (axios responses).
 */
const readRetryAfterHeader = (headers: any): string | undefined => {
  if (typeof headers?.get === 'function') {
    return headers.get('retry-after') ?? undefined;
  }
  return headers?.['retry-after'] || headers?.['Retry-After'];
};

/**
 * Extract Retry-After header value from error response and convert to milliseconds.
 * Handles both seconds (numeric) and HTTP-date formats.
 * Returns undefined if no valid Retry-After header is found.
 */
const extractRetryAfterMs = (error: any): number | undefined => {
  const retryAfter =
    readRetryAfterHeader(error?.response?.headers) || readRetryAfterHeader(error?.headers);

  if (!retryAfter) {
    return undefined;
  }

  // If it's numeric, treat as seconds and convert to milliseconds
  const numericValue = parseInt(String(retryAfter), 10);
  if (!isNaN(numericValue) && numericValue > 0) {
    return numericValue * 1000;
  }

  // If it's an HTTP date, parse it and calculate delay until that time
  try {
    const retryAtTime = new Date(retryAfter).getTime();
    if (!isNaN(retryAtTime)) {
      const delayMs = Math.max(0, retryAtTime - Date.now());
      return delayMs > 0 ? delayMs : undefined;
    }
  } catch (e) {
    // Ignore parsing errors
  }

  return undefined;
};

const applyConfiguredBasePacingDelay = (basePacingDelayMs?: number): void => {
  const normalizedBaseDelay =
    typeof basePacingDelayMs === 'number' &&
    !Number.isNaN(basePacingDelayMs) &&
    basePacingDelayMs >= 0
      ? Math.floor(basePacingDelayMs)
      : SAFE_BASE_PACING_DELAY_MS;
  const previousBaseDelay = configuredBasePacingDelayMs;

  configuredBasePacingDelayMs = normalizedBaseDelay;

  if (
    adaptivePacingDelayMs === previousBaseDelay ||
    adaptivePacingDelayMs < configuredBasePacingDelayMs
  ) {
    adaptivePacingDelayMs = configuredBasePacingDelayMs;
  }
};

const getAdaptivePacingDelayMs = (): number => {
  if (
    lastPacingIncreaseAt > 0 &&
    Date.now() - lastPacingIncreaseAt > SAFE_PACING_COOLDOWN_MS &&
    adaptivePacingDelayMs > configuredBasePacingDelayMs
  ) {
    // After the cooldown period (aligned with rate limit window resets),
    // immediately restore pacing to base level instead of decrementing gradually.
    // This allows faster recovery and more throughput once the provider's rate limit resets.
    adaptivePacingDelayMs = configuredBasePacingDelayMs;
  }

  return adaptivePacingDelayMs;
};

const increaseAdaptivePacingDelay = (status?: number): void => {
  const previousDelay = adaptivePacingDelayMs;
  adaptivePacingDelayMs = Math.min(
    SAFE_MAX_PACING_DELAY_MS,
    adaptivePacingDelayMs + SAFE_PACING_DELAY_STEP_MS,
  );
  lastPacingIncreaseAt = Date.now();

  if (adaptivePacingDelayMs !== previousDelay) {
    logger.warn(
      `[Embedding][Throttle] Increased pacing delay to ${adaptivePacingDelayMs}ms after status=${status ?? 'unknown'}`,
    );
  }
};

const executeWithRetry = async <T>(
  operation: () => Promise<T>,
  context: { provider: string; model?: string; baseURL?: string },
): Promise<T> => {
  let totalRetryTimeMs = 0;
  let attempt = 1;
  let exponentialAttempt = 0;

  while (true) {
    try {
      return await operation();
    } catch (error: any) {
      const status = extractErrorStatus(error);
      const isRetryable = isRetryableStatus(status);

      if (!isRetryable) {
        throw error;
      }

      let waitMs: number;

      if (status === 403 || status === 429) {
        // STRATEGY FOR RATE LIMIT ERRORS (403/429):
        // - With Retry-After header: always honor the server's instruction unconditionally.
        //   Applying a self-imposed budget here would be counterproductive: if the server says
        //   "wait 8 minutes", cutting it short means the next attempt would fail immediately again.
        // - Without Retry-After header: use a 63s cooldown and apply the 5-minute budget as a
        //   safety net to avoid retrying blindly forever.
        increaseAdaptivePacingDelay(status);
        const retryAfterMs = extractRetryAfterMs(error);
        if (retryAfterMs !== undefined && retryAfterMs > 0) {
          // Server specified an explicit wait — honor it regardless of accumulated time.
          waitMs = retryAfterMs;
          logger.warn(
            `[Embedding][Retry] provider=${context.provider}, model=${context.model || 'unknown'}, baseURL=${context.baseURL || 'default'}, status=${status}, attempt=${attempt}, respecting Retry-After header: ${waitMs}ms`,
          );
        } else {
          // No Retry-After header: use 63 second cooldown and apply the 5-minute safety budget.
          waitMs = 63 * 1000;
          logger.warn(
            `[Embedding][Retry] provider=${context.provider}, model=${context.model || 'unknown'}, baseURL=${context.baseURL || 'default'}, status=${status}, attempt=${attempt}, applying 63s rate-limit cooldown (no Retry-After header found)`,
          );

          if (totalRetryTimeMs + waitMs > MAX_TOTAL_RETRY_TIME_MS) {
            const remainingMs = MAX_TOTAL_RETRY_TIME_MS - totalRetryTimeMs;
            logger.warn(
              `[Embedding][Retry] Max retry time limit reached (no Retry-After). totalTime=${totalRetryTimeMs}ms, nextWait=${waitMs}ms, remaining=${remainingMs}ms, limit=${MAX_TOTAL_RETRY_TIME_MS}ms. Throwing error.`,
            );
            throw error;
          }
        }

        totalRetryTimeMs += waitMs;
      } else {
        // STRATEGY FOR OTHER ERRORS (503, 504, etc):
        // Fixed exponential sequence: 4s, 8s, 16s, 30s, 60s, 120s, 240s — exactly 7 attempts.
        // No time budget imposed; all 7 attempts will be made regardless of total elapsed time.
        if (exponentialAttempt >= RETRY_EXPONENTIAL_SEQUENCE_MS.length) {
          logger.warn(
            `[Embedding][Retry] Exhausted all ${RETRY_EXPONENTIAL_SEQUENCE_MS.length} exponential backoff attempts. provider=${context.provider}, model=${context.model || 'unknown'}, status=${status}. Throwing error.`,
          );
          throw error;
        }

        waitMs = withJitter(RETRY_EXPONENTIAL_SEQUENCE_MS[exponentialAttempt]);
        logger.warn(
          `[Embedding][Retry] provider=${context.provider}, model=${context.model || 'unknown'}, baseURL=${context.baseURL || 'default'}, status=${status}, attempt=${attempt} (exponential ${exponentialAttempt + 1}/${RETRY_EXPONENTIAL_SEQUENCE_MS.length}), waiting=${waitMs}ms`,
        );
        exponentialAttempt++;
      }

      logger.log(
        `[Embedding][Retry] Attempt ${attempt} failed. Waiting ${waitMs}ms before retry...`,
      );
      await sleep(waitMs);
      attempt++;
    }
  }
};

const waitForEmbeddingPacing = async (): Promise<void> => {
  const now = Date.now();
  const elapsed = now - lastEmbeddingCallAt;
  const pacingDelayMs = getAdaptivePacingDelayMs();
  const waitMs = lastEmbeddingCallAt === 0 ? 0 : Math.max(0, pacingDelayMs - elapsed);
  if (waitMs > 0) {
    logger.log(`[Embedding][Queue] Pacing wait ${waitMs}ms before next API call`);
    await sleep(waitMs);
  }
  lastEmbeddingCallAt = Date.now();
};

/**
 * Serializes all embedding API calls through a single promise queue so that
 * parallel sync operations cannot bypass the adaptive pacing delay.
 */
const withEmbeddingQueue = <T>(operation: () => Promise<T>): Promise<T> => {
  const result = embeddingQueueTail.then(async () => {
    await waitForEmbeddingPacing();
    return operation();
  });
  // Keep tail void-typed so the chain does not accumulate resolved values.
  embeddingQueueTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
};

const triggerFullEmbeddingResync = (reason: string): void => {
  if (fullResyncRequester) {
    fullResyncRequester(reason);
    return;
  }

  void import('./embeddingSyncScheduler.js')
    .then(({ requestFullResync }) =>
      requestFullResync(reason, { bumpGeneration: true }).catch((error) => {
        logger.error('[EMBED_SYNC_ERROR] Full embeddings resync failed', { reason, error });
      }),
    )
    .catch((error) => {
      logger.error('[EMBED_SYNC_ERROR] Failed to schedule full embeddings resync', {
        reason,
        error,
      });
    });
};

// pgvector index limits (as of pgvector 0.7.0+)
// - vector type: up to 2,000 dimensions for both HNSW and IVFFlat
// - halfvec type: up to 4,000 dimensions (can be used for higher dimensional vectors via casting)
// - bit type: up to 64,000 dimensions
// HNSW is recommended as the default choice for better performance and robustness
export const VECTOR_MAX_DIMENSIONS = 2000;
export const HALFVEC_MAX_DIMENSIONS = 4000;

/**
 * Create an appropriate vector index based on the embedding dimensions
 *
 * According to Supabase/pgvector best practices:
 * - HNSW should be the default choice due to better performance and robustness
 * - HNSW indexes can be created immediately (unlike IVFFlat which needs data first)
 * - For vectors > 2000 dimensions, use halfvec casting (up to 4000 dimensions)
 *
 * Index strategy:
 * 1. For dimensions <= 2000: Use HNSW with vector type (best choice)
 * 2. For dimensions 2001-4000: Use HNSW with halfvec casting
 * 3. For dimensions > 4000: No index supported, warn user
 *
 * @param dataSource The TypeORM DataSource
 * @param dimensions The embedding dimensions
 * @param tableName The table name (default: 'vector_embeddings')
 * @param columnName The column name (default: 'embedding')
 * @returns Promise<{success: boolean, indexType: string | null, message: string}>
 */
export async function createVectorIndex(
  dataSource: { query: (sql: string) => Promise<unknown> },
  dimensions: number,
  tableName: string = 'vector_embeddings',
  columnName: string = 'embedding',
): Promise<{ success: boolean; indexType: string | null; message: string }> {
  const indexName = `idx_${tableName}_${columnName}`;

  // Drop any existing index first
  try {
    await dataSource.query(`DROP INDEX IF EXISTS ${indexName};`);
  } catch {
    // Ignore errors when dropping non-existent index
  }

  // Strategy 1: For dimensions <= 2000, use standard HNSW (recommended default)
  if (dimensions <= VECTOR_MAX_DIMENSIONS) {
    try {
      // HNSW is the recommended default - better performance and doesn't require pre-existing data
      await dataSource.query(`
        CREATE INDEX ${indexName}
        ON ${tableName} USING hnsw (${columnName} vector_cosine_ops);
      `);
      logger.log(`Created HNSW index for ${dimensions}-dimensional vectors.`);
      return {
        success: true,
        indexType: 'hnsw',
        message: `HNSW index created successfully for ${dimensions} dimensions`,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.warn(`HNSW index creation failed: ${errorMessage}`);

      // Fallback to IVFFlat if HNSW fails (e.g., older pgvector version)
      try {
        await dataSource.query(`
          CREATE INDEX ${indexName}
          ON ${tableName} USING ivfflat (${columnName} vector_cosine_ops) WITH (lists = 100);
        `);
        logger.log(`Created IVFFlat index for ${dimensions}-dimensional vectors (fallback).`);
        return {
          success: true,
          indexType: 'ivfflat',
          message: `IVFFlat index created successfully for ${dimensions} dimensions`,
        };
      } catch (ivfError: unknown) {
        const ivfErrorMessage = ivfError instanceof Error ? ivfError.message : 'Unknown error';
        logger.warn(`IVFFlat index creation also failed: ${ivfErrorMessage}`);
        return {
          success: false,
          indexType: null,
          message: `No index created: ${errorMessage}`,
        };
      }
    }
  }

  // Strategy 2: For dimensions 2001-4000, use halfvec casting with HNSW
  if (dimensions <= HALFVEC_MAX_DIMENSIONS) {
    try {
      // Use halfvec type casting for high-dimensional vectors (pgvector 0.7.0+)
      await dataSource.query(`
        CREATE INDEX ${indexName}
        ON ${tableName} USING hnsw ((${columnName}::halfvec(${dimensions})) halfvec_cosine_ops);
      `);
      logger.log(`Created HNSW index with halfvec casting for ${dimensions}-dimensional vectors.`);
      return {
        success: true,
        indexType: 'hnsw-halfvec',
        message: `HNSW index (halfvec) created successfully for ${dimensions} dimensions`,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const isHalfvecNotSupported =
        errorMessage.includes('halfvec') ||
        errorMessage.includes('type does not exist') ||
        errorMessage.includes('operator class');

      if (isHalfvecNotSupported) {
        logger.warn('');
        logger.warn('═══════════════════════════════════════════════════════════════════════════');
        logger.warn('  ⚠️  HIGH-DIMENSIONAL EMBEDDING INDEX WARNING');
        logger.warn('═══════════════════════════════════════════════════════════════════════════');
        logger.warn(
          `  Your embeddings have ${dimensions} dimensions, which requires halfvec support.`,
        );
        logger.warn('');
        logger.warn('  pgvector dimension limits:');
        logger.warn(`  - vector type: max ${VECTOR_MAX_DIMENSIONS} dimensions`);
        logger.warn(`  - halfvec type: max ${HALFVEC_MAX_DIMENSIONS} dimensions (pgvector 0.7.0+)`);
        logger.warn('');
        logger.warn('  RECOMMENDATIONS:');
        logger.warn('  1. Upgrade pgvector to >= 0.7.0 for halfvec support');
        logger.warn('  2. Or use a smaller embedding model:');
        logger.warn(
          '     - text-embedding-3-small (1536 dimensions) instead of text-embedding-3-large',
        );
        logger.warn('     - bge-m3 (1024 dimensions)');
        logger.warn('');
        logger.warn('  Vector search will work but may be slower without an optimized index.');
        logger.warn('═══════════════════════════════════════════════════════════════════════════');
        logger.warn('');
      } else {
        logger.warn(`HNSW halfvec index creation failed: ${errorMessage}`);
      }

      return {
        success: false,
        indexType: null,
        message: `No vector index created for ${dimensions} dimensions. ${errorMessage}`,
      };
    }
  }

  // Strategy 3: For dimensions > 4000, no index is supported
  logger.warn('');
  logger.warn('═══════════════════════════════════════════════════════════════════════════');
  logger.warn('  ⚠️  EMBEDDING DIMENSIONS EXCEED INDEX LIMITS');
  logger.warn('═══════════════════════════════════════════════════════════════════════════');
  logger.warn(`  Your embeddings have ${dimensions} dimensions, which exceeds all limits:`);
  logger.warn(`  - vector type: max ${VECTOR_MAX_DIMENSIONS} dimensions`);
  logger.warn(`  - halfvec type: max ${HALFVEC_MAX_DIMENSIONS} dimensions`);
  logger.warn('');
  logger.warn('  RECOMMENDATIONS:');
  logger.warn('  1. Use a smaller embedding model:');
  logger.warn('     - text-embedding-3-small (1536 dimensions)');
  logger.warn('     - text-embedding-3-large (3072 dimensions) with halfvec');
  logger.warn('     - bge-m3 (1024 dimensions)');
  logger.warn('  2. Or use dimensionality reduction (PCA) to reduce vector size');
  logger.warn('');
  logger.warn('  Vector search will work but will be slow without an index.');
  logger.warn('═══════════════════════════════════════════════════════════════════════════');
  logger.warn('');

  return {
    success: false,
    indexType: null,
    message: `Dimensions (${dimensions}) exceed maximum indexable limit (${HALFVEC_MAX_DIMENSIONS})`,
  };
}

// Get dimensions for a model
const getDimensionsForModel = (model: string, configuredDimensions?: number): number => {
  if (configuredDimensions !== undefined) {
    return configuredDimensions;
  }

  model = model.toLowerCase();
  if (model.includes('bge-m3')) {
    return BGE_DIMENSIONS;
  } else if (model.includes('text-embedding-3-large')) {
    return EMBEDDING_DIMENSIONS_LARGE;
  } else if (model.includes('text-embedding-3')) {
    return EMBEDDING_DIMENSIONS_SMALL;
  } else if (model.includes('gemini-embedding-001')) {
    // Google Gemini gemini-embedding-001 defaults to 3072 dimensions.
    // Future implementation improvements may allow configurable dimensions
    // for Gemini models, but for now we will assume the default.
    return GEMINI_EMBEDDING_DIMENSIONS;
  } else if (model === 'fallback' || model === 'simple-hash') {
    return FALLBACK_DIMENSIONS;
  }
  // Default to OpenAI small model dimensions
  return EMBEDDING_DIMENSIONS_SMALL;
};

/**
 * Whether a model/backend is known to support the OpenAI `dimensions` request
 * parameter (Matryoshka Representation Learning / MRL).
 *
 * Many popular open embedding models/backends (Qwen3-Embedding, BGE, most
 * vLLM/sglang deployments) reject the parameter outright — even when the value
 * equals the model's native dimension (issue #1131) — so MCPHub must not send
 * it blindly. Only models known to support configurable output dimensions are
 * granted the parameter automatically.
 */
const supportsDimensionsParameter = (model: string): boolean => {
  const normalized = model.toLowerCase();
  return normalized.includes('text-embedding-3') || normalized.includes('gemini-embedding');
};

/**
 * Decide whether the `dimensions` request parameter should be forwarded to the
 * embedding provider for the given model.
 *
 * The parameter is only meaningful when a dimension is configured, and it is an
 * MRL feature: recognized MRL-capable models get it automatically, while
 * `embeddingDimensionsApiPassthrough` forces it for any other model (e.g. a
 * self-hosted MRL proxy MCPHub does not recognize).
 */
const shouldForwardDimensionsToApi = (
  model: string,
  configuredDimensions: number | undefined,
  forcePassthrough: boolean | undefined,
): boolean => {
  if (configuredDimensions === undefined) {
    return false;
  }
  return forcePassthrough === true || supportsDimensionsParameter(model);
};

// Only explicit encoding rejections qualify for negotiation, never generic request failures.
const isEncodingRejected = (error: unknown): boolean => {
  if (extractErrorStatus(error) !== 400 && extractErrorStatus(error) !== 422) return false;
  const detail = error as { error?: { param?: string; message?: string }; message?: string };
  if (detail.error?.param && detail.error.param !== 'encoding_format') return false;
  const message = detail.error?.message ?? detail.message ?? '';
  return (
    (detail.error?.param === 'encoding_format' || /\bencoding_format\b/i.test(message)) &&
    /unsupported|not supported|does not support|invalid|must be|only|not allowed|unknown|unrecognized/i.test(
      message,
    )
  );
};

const decodeEmbedding = (value: unknown): number[] => {
  if (typeof value === 'string') {
    if (
      !value.length ||
      value.length % 4 !== 0 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value) ||
      Buffer.from(value, 'base64').length % 4 !== 0
    ) {
      throw new Error('Invalid base64 embedding response');
    }
    value = toFloat32Array(value);
  }
  if (
    !Array.isArray(value) ||
    !value.length ||
    !value.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    throw new Error('Embedding response must contain a non-empty array of finite numbers');
  }
  return normalizeEmbedding(value);
};

/**
 * Generate text embedding using OpenAI's embedding model
 *
 * NOTE: embeddings are 1536 dimensions by default.
 * If you previously used the fallback implementation (100 dimensions),
 * you may need to rebuild your vector database indices after switching.
 *
 * @param text Text to generate embeddings for
 * @param kind Whether the text is a search query or an indexed document; selects the
 *   configured task prefix (embeddingQueryPrefix / embeddingDocumentPrefix)
 * @returns Promise with vector embedding as number array
 */
async function generateEmbedding(
  text: string,
  kind: 'query' | 'document',
  snapshot?: SmartRoutingConfig,
): Promise<number[]> {
  const smartRoutingConfig = snapshot ?? (await getSmartRoutingConfig());
  const provider = smartRoutingConfig.embeddingProvider || 'openai';

  // Normalize whitespace before generating the embedding (issue #639):
  // tool descriptions fetched from MCP servers can contain raw newline characters
  // and other whitespace that introduce noise into the vector representation,
  // potentially affecting the quality of semantic search results.
  text = text.replace(/\s+/g, ' ').trim();

  // The task prefix goes on after normalization so its trailing space survives, and
  // before truncation so it is never the part that gets cut. The lexical fallback
  // embeds the bare text: prefix words would only add noise to it.
  const prefix =
    (kind === 'query'
      ? smartRoutingConfig.embeddingQueryPrefix
      : smartRoutingConfig.embeddingDocumentPrefix) || '';
  const input = prefix + text;

  if (provider === 'google_gemini') {
    const maxTokens =
      smartRoutingConfig.embeddingMaxTokens ??
      getModelDefaultTokenLimit(smartRoutingConfig.embeddingModel);
    const truncatedInput = truncateWithHeuristic(input, maxTokens);
    const options = {
      project: smartRoutingConfig.googleCloudProject || '',
      location: smartRoutingConfig.googleCloudLocation || 'us-central1',
      model: smartRoutingConfig.embeddingModel,
      dimensions: smartRoutingConfig.embeddingDimensions,
    };
    const load = () => {
      applyConfiguredBasePacingDelay(smartRoutingConfig.basePacingDelayMs);
      return withEmbeddingQueue(() =>
        executeWithRetry(() => generateGoogleCloudEmbedding(truncatedInput, kind, options), {
          provider,
          model: options.model,
        }),
      );
    };
    if (kind !== 'query' || !text) return load();
    return queryEmbeddingCache.getOrCreate(
      JSON.stringify([provider, options, maxTokens, sha256(text), sha256(prefix)]),
      load,
    );
  }

  if (provider === 'azure_openai') {
    const azureConfig = getAzureOpenAIConfig(smartRoutingConfig);

    if (!azureConfig.endpoint || !azureConfig.apiKey) {
      logger.warn('Azure OpenAI endpoint/key not configured. Using fallback embedding method.');
      return generateFallbackEmbedding(text);
    }

    const load = async () => {
      applyConfiguredBasePacingDelay(smartRoutingConfig.basePacingDelayMs);
      try {
        return await withEmbeddingQueue(() =>
          executeWithRetry(() => generateAzureOpenAIEmbedding(input, azureConfig), {
            provider,
            model: smartRoutingConfig.azureOpenaiEmbeddingModel,
            baseURL: azureConfig.endpoint,
          }),
        );
      } catch (error) {
        const status = extractErrorStatus(error);
        logger.warn('Azure OpenAI embeddings request failed after retries', {
          status: status ?? 'unknown',
          endpoint: azureConfig.endpoint || 'missing',
          deployment: azureConfig.embeddingDeployment || 'missing',
          apiVersion: azureConfig.apiVersion || 'missing',
          error,
        });
        throw error;
      }
    };

    if (kind !== 'query' || !text) return load();
    // Hash query text (and prefix) so long search strings do not bloat retained cache keys.
    const cacheKey = JSON.stringify([
      provider,
      sha256(text),
      sha256(prefix),
      azureConfig.endpoint,
      azureConfig.embeddingDeployment,
      azureConfig.apiVersion,
      azureConfig.embeddingModel,
      azureConfig.dimensions,
      azureConfig.dimensionsApiPassthrough,
      azureConfig.maxTokens,
      sha256(azureConfig.apiKey),
      azureConfig.tokenizerApiKey ? sha256(azureConfig.tokenizerApiKey) : undefined,
    ]);
    return queryEmbeddingCache.getOrCreate(cacheKey, load);
  }

  const config = await getLlmProviderConfig(smartRoutingConfig);

  if (!config.apiKey) {
    logger.warn('OpenAI API key is not configured. Using fallback embedding method.');
    return generateFallbackEmbedding(text);
  }

  // Truncate text to the model's token limit using precise tokenization.
  // Apply a safety margin for providers where the local tokenizer may count
  // slightly fewer tokens than the server-side tokenizer (e.g. SiliconFlow).
  const TOKEN_SAFETY_FACTOR = 0.92; // 8% safety margin for token counting discrepancies
  const isSiliconFlow = config.baseURL?.includes('siliconflow.cn');
  const rawMaxTokens =
    smartRoutingConfig.embeddingMaxTokens ?? getModelDefaultTokenLimit(config.embeddingModel);
  const maxTokens = isSiliconFlow ? Math.floor(rawMaxTokens * TOKEN_SAFETY_FACTOR) : rawMaxTokens;
  const encodingFormatSetting = smartRoutingConfig.embeddingEncodingFormat || 'auto';
  const dimensionsApiPassthrough = smartRoutingConfig.embeddingDimensionsApiPassthrough ?? false;
  const customHeaders = process.env.OPENAI_CUSTOM_HEADERS;
  // The SDK also accepts these environment overrides for provider routing.
  const encodingIdentity = [
    provider,
    (config.baseURL ?? process.env.OPENAI_BASE_URL) || OPENAI_DEFAULT_BASE_URL,
    config.embeddingModel,
    sha256(config.apiKey),
    config.embeddingDimensions,
    dimensionsApiPassthrough,
    encodingFormatSetting,
    process.env.OPENAI_ORG_ID,
    process.env.OPENAI_PROJECT_ID,
    customHeaders ? sha256(customHeaders) : undefined,
  ];
  const load = () => {
    applyConfiguredBasePacingDelay(smartRoutingConfig.basePacingDelayMs);
    return generateOpenAIEmbedding(input, config, {
      maxTokens,
      encodingFormatSetting,
      dimensionsApiPassthrough,
      encodingCacheKey: JSON.stringify(encodingIdentity),
    });
  };

  if (kind !== 'query' || !text) return load();
  // Hash query text (and prefix) so long search strings do not bloat retained cache keys.
  const cacheKey = JSON.stringify([encodingIdentity, sha256(text), sha256(prefix), maxTokens]);
  return queryEmbeddingCache.getOrCreate(cacheKey, load);
}

/** Requests an OpenAI-compatible vector using the resolved embedding options. */
async function generateOpenAIEmbedding(
  input: string,
  config: Awaited<ReturnType<typeof getLlmProviderConfig>>,
  {
    maxTokens,
    encodingFormatSetting,
    dimensionsApiPassthrough,
    encodingCacheKey,
  }: {
    maxTokens: number;
    encodingFormatSetting: NonNullable<SmartRoutingConfig['embeddingEncodingFormat']>;
    dimensionsApiPassthrough: boolean;
    encodingCacheKey: string;
  },
): Promise<number[]> {
  const openai = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL });

  let truncatedText: string;
  const _truncateStart = Date.now();
  try {
    truncatedText = await truncateToTokenLimit(
      input,
      maxTokens,
      config.embeddingModel,
      config.apiKey,
    );
  } catch (truncationError) {
    logger.warn(
      `Token truncation failed for model ${config.embeddingModel}: ${
        truncationError instanceof Error ? truncationError.message : String(truncationError)
      }. Falling back to character-based truncation.`,
    );
    // As a fallback, use the shared conservative character-based heuristic (~3 chars/token)
    // to prevent oversized text from causing a failure in the embedding API call.
    truncatedText = truncateWithHeuristic(input, maxTokens);
  }
  logger.debug(
    `[Embedding] Truncation: ${input.length} → ${truncatedText.length} chars (${Date.now() - _truncateStart}ms, maxTokens=${maxTokens})`,
  );

  // Only forward `dimensions` for models known to support it (or when the user
  // explicitly opts into passthrough). Non-MRL deployments reject the parameter
  // outright — even when the value equals the model's native dimension
  // (issue #1131).
  const forwardDimensions = shouldForwardDimensionsToApi(
    config.embeddingModel,
    config.embeddingDimensions,
    dimensionsApiPassthrough,
  );

  const embeddingPayload = {
    model: config.embeddingModel,
    ...(forwardDimensions && config.embeddingDimensions !== undefined
      ? { dimensions: config.embeddingDimensions }
      : {}),
    input: truncatedText,
  } as const;

  const _requestStart = Date.now();
  try {
    return await withEmbeddingQueue(async () => {
      if (embeddingEncodingCache?.key !== encodingCacheKey) embeddingEncodingCache = undefined;
      let encodingFormat =
        encodingFormatSetting === 'auto'
          ? (embeddingEncodingCache?.format ?? 'base64')
          : encodingFormatSetting;
      let firstRequest = true;
      const request = () => {
        const payload = {
          ...embeddingPayload,
          ...(encodingFormat === 'default' ? {} : { encoding_format: encodingFormat }),
        };
        if (process.env.DEBUG === 'true') {
          logger.log(
            `[Embedding] HTTP request details: ${JSON.stringify(
              {
                url: `${(config.baseURL || OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, '')}/embeddings`,
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${maskApiKey(config.apiKey || '')}`,
                  'Content-Type': 'application/json',
                },
                payload,
              },
              null,
              2,
            )}`,
          );

          logger.log(
            `[Embedding] Reproducible curl (copy/paste and replace <YOUR_API_KEY>):\n${buildEmbeddingsDebugCurl(config.baseURL, payload)}`,
          );
        }
        logger.debug(
          `[Embedding] API request → model=${config.embeddingModel}, encoding_format=${encodingFormat}, input_length=${truncatedText.length} chars | input_preview: "${truncatedText.substring(0, 200).replace(/\s+/g, ' ')}"`,
        );
        return executeWithRetry(
          async () => {
            // The queue paces the first request; retries and negotiation also need pacing.
            if (!firstRequest) await waitForEmbeddingPacing();
            firstRequest = false;
            // The SDK inserts base64 when the parameter is omitted; use the raw endpoint instead.
            return encodingFormat === 'default'
              ? openai.post<OpenAI.Embeddings.CreateEmbeddingResponse>('/embeddings', {
                  body: payload,
                })
              : openai.embeddings.create(payload);
          },
          {
            provider: 'openai',
            model: config.embeddingModel,
            baseURL: config.baseURL,
          },
        );
      };
      let response;
      while (true) {
        try {
          response = await request();
          break;
        } catch (error) {
          if (
            encodingFormatSetting !== 'auto' ||
            encodingFormat === 'default' ||
            !isEncodingRejected(error)
          )
            throw error;
          encodingFormat = encodingFormat === 'base64' ? 'float' : 'default';
        }
      }
      logger.debug(`[Embedding] API response OK in ${Date.now() - _requestStart}ms`);
      const embedding = decodeEmbedding(response.data?.[0]?.embedding);
      if (encodingFormatSetting === 'auto') {
        embeddingEncodingCache = { key: encodingCacheKey, format: encodingFormat };
      }
      return embedding;
    });
  } catch (error) {
    const status = extractErrorStatus(error);
    logger.warn('OpenAI-compatible embeddings request failed after retries', {
      status: status ?? 'unknown',
      baseURL: config.baseURL || 'default',
      model: config.embeddingModel || 'default',
      requestDurationMs: Date.now() - _requestStart,
      error,
    });

    throw error;
  }
}

/**
 * Fallback embedding function using a simple approach when OpenAI API is unavailable
 * @param text Text to generate embeddings for
 * @returns Vector embedding as number array
 */
function generateFallbackEmbedding(text: string): number[] {
  const words = text.toLowerCase().split(/\s+/);
  const vocabulary = [
    'search',
    'find',
    'get',
    'fetch',
    'retrieve',
    'query',
    'map',
    'location',
    'weather',
    'file',
    'directory',
    'email',
    'message',
    'send',
    'create',
    'update',
    'delete',
    'browser',
    'web',
    'page',
    'click',
    'navigate',
    'screenshot',
    'automation',
    'database',
    'table',
    'record',
    'insert',
    'select',
    'schema',
    'data',
    'image',
    'photo',
    'video',
    'media',
    'upload',
    'download',
    'convert',
    'text',
    'document',
    'pdf',
    'excel',
    'word',
    'format',
    'parse',
    'api',
    'rest',
    'http',
    'request',
    'response',
    'json',
    'xml',
    'time',
    'date',
    'calendar',
    'schedule',
    'reminder',
    'clock',
    'math',
    'calculate',
    'number',
    'sum',
    'average',
    'statistics',
    'user',
    'account',
    'login',
    'auth',
    'permission',
    'role',
  ];

  // Create vector with fallback dimensions
  const vector = new Array(FALLBACK_DIMENSIONS).fill(0);

  words.forEach((word) => {
    const index = vocabulary.indexOf(word);
    if (index >= 0 && index < vector.length) {
      vector[index] += 1;
    }
    // Add some randomness based on word hash
    const hash = word.split('').reduce((a, b) => a + b.charCodeAt(0), 0);
    vector[hash % vector.length] += 0.1;
  });

  // Normalize the vector
  const magnitude = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0));
  if (magnitude > 0) {
    return vector.map((val) => val / magnitude);
  }

  return vector;
}

const stableHashSerialize = (value: unknown): string => {
  if (value === null || value === undefined) {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableHashSerialize(item)).join(',')}]`;
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries
      .map(([key, val]) => `${JSON.stringify(key)}:${stableHashSerialize(val)}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
};

export const buildToolSetHash = (tools: Tool[], documentPrefix = ''): string => {
  // Exclude raw upstream descriptions from the hash — some MCP servers (e.g.
  // Wiz, Cortex) inject dynamic content into descriptions (permission checks,
  // scope warnings) that changes on every connection, causing cache misses and
  // unnecessary embedding regeneration. The tool's identity and schema
  // (name + inputSchema) are stable structural properties and sufficient to
  // detect real tool-set changes.
  //
  // An MCPHub description *override* is the opposite: stable user intent whose
  // change MUST invalidate the cache so the new text gets re-embedded (#1198).
  // Tools carrying the hasDescriptionOverride marker therefore contribute
  // their (overridden) description to the hash; tools without an override
  // contribute `null` and stay immune to upstream description churn.
  const normalized = tools
    .map((tool) => {
      const tags = normalizeTagList(tool.tags);
      return {
        name: tool.name || '',
        inputSchema: tool.inputSchema || null,
        description: tool.hasDescriptionOverride ? (tool.description ?? '') : null,
        ...(tags.length > 0 ? { tags } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  // The document prefix is part of what gets embedded, so changing it must invalidate
  // the stored rows. It only joins the hash when set, so hashes computed before the
  // setting existed stay valid.
  const hashInput = documentPrefix ? { tools: normalized, documentPrefix } : normalized;

  // Derive the cache key with a memory-hard KDF (scrypt) rather than a bare
  // digest: inputs may embed configuration-derived content, so a deliberately
  // expensive keyed derivation is the appropriate construction. Parameters
  // are tuned down (~2ms) because this runs on tool-set refreshes only.
  return scryptSync(stableHashSerialize(hashInput), TOOLSET_HASH_KEY, 32, {
    N: 2048,
    r: 8,
    p: 1,
  }).toString('hex');
};

export const buildServerSearchableText = (
  serverName: string,
  description?: string | null,
  tags?: readonly string[] | null,
): string => [serverName, description || '', ...normalizeTagList(tags)].filter(Boolean).join(' ');

const parseEmbeddingMetadata = (metadata: unknown): Record<string, any> | null => {
  if (!metadata) {
    return null;
  }

  if (typeof metadata === 'string') {
    try {
      return JSON.parse(metadata);
    } catch (error) {
      logger.error('Error parsing vector embedding metadata string', safeStringify({ error }));
      return null;
    }
  }

  if (typeof metadata === 'object') {
    return metadata as Record<string, any>;
  }

  return null;
};

/**
 * Save tool information as vector embeddings
 *
 * Uses a two-phase approach to prevent DB connection staleness:
 *   Phase 1 — Generate all embeddings in memory (no DB access). For servers with many
 *             tools and slow/unavailable embedding providers (e.g. BAAI/bge-m3 behind
 *             a restricted network), this phase can take 10-60 s. Keeping DB operations
 *             out of this phase avoids exhausting connection-pool idle timeouts.
 *   Phase 2 — Verify the connection is still alive with a lightweight SELECT 1, reconnect
 *             if necessary, call checkDatabaseVectorDimensions exactly ONCE (not once per
 *             tool), and then persist all embeddings in a tight write loop.
 *
 * @param serverName Server name
 * @param tools Array of tools to save
 */
/** The text a tool is embedded from, and stored as its row's text_content. */
export const buildToolSearchableText = (tool: Tool): string =>
  [
    tool.name,
    tool.description,
    ...normalizeTagList(tool.tags),
    // Include input schema properties if available
    ...(tool.inputSchema && typeof tool.inputSchema === 'object'
      ? Object.keys(tool.inputSchema).filter((key) => key !== 'type' && key !== 'properties')
      : []),
    // Include schema property names if available
    ...(tool.inputSchema &&
    tool.inputSchema.properties &&
    typeof tool.inputSchema.properties === 'object'
      ? Object.keys(tool.inputSchema.properties)
      : []),
  ]
    .filter(Boolean)
    .join(' ');

// Only database mutations share this barrier. Provider generation remains outside
// it so cleanup does not wait for a slow provider or its retries. Dimension resets
// affect the entire table, so the persistence barrier is global, not per server.
let embeddingMutationTail: Promise<void> = Promise.resolve();
const withEmbeddingMutation = <T>(operation: () => Promise<T>): Promise<T> => {
  const run = embeddingMutationTail.then(operation);
  embeddingMutationTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
};

type EmbeddingBatch = { invalidated: boolean };
const activeEmbeddingBatches = new Map<string, Set<EmbeddingBatch>>();

export const invalidateEmbeddingBatches = (serverName: string): void => {
  for (const batch of activeEmbeddingBatches.get(serverName) ?? []) {
    batch.invalidated = true;
  }
};

// Compare only settings that affect document vectors or their destination. Keep
// secrets in memory only; neither this identity nor the config is logged.
const embeddingConfigIdentity = (config: SmartRoutingConfig): string =>
  JSON.stringify([
    config.enabled,
    config.dbUrl,
    config.embeddingProvider,
    config.googleCloudProject,
    config.googleCloudLocation,
    config.embeddingModel,
    config.embeddingDimensions,
    config.embeddingDimensionsApiPassthrough,
    config.embeddingEncodingFormat,
    config.embeddingDocumentPrefix,
    config.embeddingMaxTokens,
    config.llmProviderBaseUrl,
    config.llmProviderApiKey,
    config.azureOpenaiEndpoint,
    config.azureOpenaiApiKey,
    config.azureOpenaiApiVersion,
    config.azureOpenaiEmbeddingDeployment,
    config.azureOpenaiEmbeddingModel,
  ]);

type InternalSaveToolsOptions = {
  reportProgress?: boolean;
  // Partial updates must never remove tools omitted from this request.
  partial?: boolean;
  // With `partial` and no tools, refresh only the server embedding row.
  serverMetadataOnly?: boolean;
  // Force a lightweight dimension probe during full resync even when skip-check matches.
  verifyDimensions?: boolean;
  // Prevent nested full-resync scheduling while already inside syncAllServerToolsEmbeddings.
  inFullResync?: boolean;
};

export const saveToolsAsVectorEmbeddings = async (
  serverName: string,
  tools: Tool[],
  options: {
    reportProgress?: boolean;
    // Partial updates must never remove tools omitted from this request.
    partial?: boolean;
    // With `partial` and no tools, refresh only the server embedding row.
    serverMetadataOnly?: boolean;
  } = {},
): Promise<void> => {
  await saveToolsAsVectorEmbeddingsInternal(serverName, tools, options);
};

const saveToolsAsVectorEmbeddingsInternal = async (
  serverName: string,
  tools: Tool[],
  options: InternalSaveToolsOptions = {},
): Promise<boolean> => {
  tools = filterModelVisibleTools(tools);
  const shouldReport = options.reportProgress === true;
  let progressErrorEmitted = false;
  let lastProgressCurrent = 0;

  const emitProgress = (
    current: number,
    status: 'started' | 'in_progress' | 'completed' | 'error',
  ) => {
    if (!shouldReport) return;
    lastProgressCurrent = current;
    if (status === 'error') {
      progressErrorEmitted = true;
    }
    logService.emitStreamEvent({
      type: 'embedding-sync-progress',
      progress: { serverName, current, total: tools.length, status },
    });
  };

  const batch: EmbeddingBatch = {
    invalidated: false,
  };
  const batches = activeEmbeddingBatches.get(serverName) ?? new Set<EmbeddingBatch>();
  batches.add(batch);
  activeEmbeddingBatches.set(serverName, batches);

  try {
    if (tools.length === 0) {
      if (options.partial && !options.serverMetadataOnly) return false;
      if (!options.partial) {
        await removeServerToolEmbeddings(serverName);
        return false;
      }
    }

    const smartRoutingConfig = { ...(await getSmartRoutingConfig()) };
    const configIdentity = embeddingConfigIdentity(smartRoutingConfig);
    if (!smartRoutingConfig.enabled) {
      return false;
    }

    // Ensure database is initialized before starting
    if (!isDatabaseConnected()) {
      logger.log('Database not initialized, initializing...');
      await initializeDatabase();
    }

    const config = await getLlmProviderConfig(smartRoutingConfig);
    const persistedEmbeddingModel = resolvePersistedModel(smartRoutingConfig);
    const serverConfig = await getServerDao().findById(serverName);
    if (!serverConfig || serverConfig.enabled === false || batch.invalidated) return false;
    const serverDescription = serverConfig.description || '';
    const serverTags = normalizeTagList(serverConfig.tags);
    const serverSearchableText = buildServerSearchableText(
      serverName,
      serverDescription,
      serverTags,
    );

    const expectedContentIds = tools
      .map((tool) => `${serverName}:${tool.name}`)
      .sort((a, b) => a.localeCompare(b));
    const expectedToolSetHash = buildToolSetHash(tools, smartRoutingConfig.embeddingDocumentPrefix);
    let deferredToolsForDimensionCheck: Tool[] = [];

    // ── Partial updates: only embed tools whose row is missing or out of date ──
    // A partial list is one view of the server's index (a single tool update, or
    // the tools one user's credentials list), so the whole-set check below can
    // never match it. Compare per tool instead: same content id, model and text.
    if (options.partial && isDatabaseConnected()) {
      try {
        const partialRepo = getRepositoryFactory('vectorEmbeddings')() as VectorEmbeddingRepository;
        let staleTools: Tool[] = [];
        if (!(tools.length === 0 && options.serverMetadataOnly)) {
          const existingText = new Map(
            (
              await partialRepo.getToolIdentityByServerNameAndModel(
                serverName,
                persistedEmbeddingModel,
              )
            ).map((item) => [item.contentId, item.textContent]),
          );
          staleTools = tools.filter(
            (tool) =>
              existingText.get(`${serverName}:${tool.name}`) !== buildToolSearchableText(tool),
          );
        }
        const serverEmbStatus = await partialRepo.findEmbeddingStatus('server', serverName);
        const hasCurrentServerEmbedding =
          serverEmbStatus?.model === persistedEmbeddingModel &&
          serverEmbStatus.text_content === serverSearchableText &&
          serverEmbStatus.hasEmbedding === true;
        if (staleTools.length === 0 && hasCurrentServerEmbedding) {
          logger.log(
            `[Embedding] [${serverName}] Skipping — all ${tools.length} tool(s) of the partial update already indexed (model=${persistedEmbeddingModel})`,
          );
          return false;
        }
        logger.log(
          `[Embedding] [${serverName}] Partial update: embedding ${staleTools.length} of ${tools.length} tool(s) (model=${persistedEmbeddingModel})`,
        );
        tools = staleTools;
      } catch (partialCheckError: any) {
        logger.warn(
          `[Embedding] [${serverName}] Partial freshness check failed, embedding every listed tool: ${partialCheckError?.message ?? partialCheckError}`,
        );
      }
    }

    // ── Skip check: avoid regenerating embeddings that are already up-to-date ──
    // Validate exact content IDs and a tool-set hash/version marker to avoid
    // false positives when only counts match but the actual tool set changed.
    // This is an optimization to skip the expensive embedding generation phase when
    // nothing changed, which can save a lot of time for servers with many tools and
    // slow embedding providers. It also prevents rewrites on every server restart.
    if (!options.partial && isDatabaseConnected()) {
      try {
        const skipCheckRepo = getRepositoryFactory(
          'vectorEmbeddings',
        )() as VectorEmbeddingRepository;
        const existingCount = await skipCheckRepo.countByServerNameAndModel(
          serverName,
          persistedEmbeddingModel,
        );

        if (existingCount !== tools.length) {
          logger.log(
            `[Embedding] [${serverName}] Generating embeddings: existing=${existingCount}, expected=${tools.length} (model=${persistedEmbeddingModel}, hash=${expectedToolSetHash.substring(0, 12)})`,
          );
        } else {
          const existingIdentities = await skipCheckRepo.getToolIdentityByServerNameAndModel(
            serverName,
            persistedEmbeddingModel,
          );

          const existingContentIds = existingIdentities
            .map((item) => item.contentId)
            .sort((a, b) => a.localeCompare(b));
          const hasExactContentIds =
            existingContentIds.length === expectedContentIds.length &&
            existingContentIds.every((contentId, idx) => contentId === expectedContentIds[idx]);
          const hasMatchingToolSetHash =
            existingIdentities.length > 0 &&
            existingIdentities.every((item) => item.toolSetHash === expectedToolSetHash);
          // Use raw-SQL-backed findEmbeddingStatus to avoid TypeORM silently
          // deserializing the pgvector column as null on a plain findOneBy() call.
          const serverEmbStatus = await skipCheckRepo.findEmbeddingStatus('server', serverName);
          const hasCurrentServerEmbedding =
            serverEmbStatus?.model === persistedEmbeddingModel &&
            serverEmbStatus.text_content === serverSearchableText &&
            serverEmbStatus.hasEmbedding === true;

          if (
            !options.verifyDimensions &&
            hasExactContentIds &&
            hasMatchingToolSetHash &&
            hasCurrentServerEmbedding
          ) {
            logger.log(
              `[Embedding] [${serverName}] Skipping — tool set already up-to-date (model=${persistedEmbeddingModel}, hash=${expectedToolSetHash.substring(0, 12)})`,
            );
            return false;
          }

          if (hasExactContentIds && hasMatchingToolSetHash) {
            logger.log(
              `[Embedding] [${serverName}] Tool set already up-to-date — refreshing server embedding only (model=${persistedEmbeddingModel}, hash=${expectedToolSetHash.substring(0, 12)})`,
            );
            deferredToolsForDimensionCheck = tools;
            tools = [];
          } else {
            logger.log(
              `[Embedding] [${serverName}] Generating embeddings: existing=${existingCount}, expected=${tools.length} (model=${persistedEmbeddingModel}, hash=${expectedToolSetHash.substring(0, 12)})`,
            );
          }
        }
      } catch (skipCheckError: any) {
        logger.warn(
          `[Embedding] [${serverName}] Skip check failed, proceeding with full sync: ${skipCheckError?.message ?? skipCheckError}`,
        );
      }
    }

    // ── Phase 1: Generate all embeddings in memory (no DB access) ──────────────
    // This can take a significant amount of time for servers with many tools and
    // slow or unreachable embedding providers. Performing DB writes here would
    // interleave long network/compute waits with DB queries, risking connection
    // pool staleness (empty driverError) on the subsequent writes.
    const toolEmbeddings: Array<{
      tool: Tool;
      searchableText: string;
      embedding: number[];
    }> = [];

    let vectorDimensionsReset = false;

    const generateToolEmbeddings = async (): Promise<void> => {
      emitProgress(0, 'started');

      for (let _toolIdx = 0; _toolIdx < tools.length; _toolIdx++) {
        const tool = tools[_toolIdx];

        const searchableText = buildToolSearchableText(tool);

        logger.debug(
          `[Embedding] [${serverName}] Tool ${_toolIdx + 1}/${tools.length}: "${tool.name}" | raw text: ${searchableText.length} chars | preview: "${searchableText.substring(0, 200).replace(/\s+/g, ' ')}"`,
        );

        try {
          const embedding = await generateEmbedding(searchableText, 'document', smartRoutingConfig);
          toolEmbeddings.push({ tool, searchableText, embedding });
          emitProgress(_toolIdx + 1, 'in_progress');
        } catch (error: any) {
          const status = extractErrorStatus(error);
          logger.warn('[EMBED_SYNC_ERROR] Failed while embedding tool', {
            serverName,
            toolName: tool.name,
            status: status ?? 'unknown',
            error: summarizeErrorForLogging(error),
          });
          emitProgress(_toolIdx, 'error');
          throw error;
        }
      }
    };

    await generateToolEmbeddings();

    let serverEmbedding: number[];
    try {
      serverEmbedding = await generateEmbedding(
        serverSearchableText,
        'document',
        smartRoutingConfig,
      );
    } catch (error: any) {
      const status = extractErrorStatus(error);
      logger.warn('[EMBED_SYNC_ERROR] Failed while embedding server metadata', {
        serverName,
        status: status ?? 'unknown',
        error: summarizeErrorForLogging(error),
      });
      emitProgress(toolEmbeddings.length, 'error');
      throw error;
    }

    if (deferredToolsForDimensionCheck.length > 0 && serverEmbedding.length > 0) {
      let currentDimensions = 0;
      let dimensionCheckFailed = false;
      try {
        if (!isDatabaseConnected()) {
          await initializeDatabase();
        }
        currentDimensions = await readCurrentDatabaseVectorDimensions({
          throwOnRecordCheckError: true,
        });
      } catch (error) {
        dimensionCheckFailed = true;
        logger.warn(
          `[Embedding] [${serverName}] Could not verify vector dimensions before server-only refresh, regenerating tool embeddings`,
          { error },
        );
      }
      if (dimensionCheckFailed || currentDimensions !== serverEmbedding.length) {
        logger.log(
          `[Embedding] [${serverName}] Vector dimensions mismatch or unverified (${currentDimensions} vs ${serverEmbedding.length}) — regenerating ${deferredToolsForDimensionCheck.length} tool embedding(s)`,
        );
        tools = deferredToolsForDimensionCheck;
        deferredToolsForDimensionCheck = [];
        await generateToolEmbeddings();
      }
    }

    const persistBatch = async (): Promise<
      'persisted' | 'discarded' | 'regenerate_tools' | 'defer_metadata_refresh'
    > =>
      withEmbeddingMutation(async () => {
        // ── Phase 2: Persist embeddings to DB ──────────────────────────────────────
        // Probe the connection before writing; reconnect if it went stale during the
        // (potentially long) embedding-generation phase above.
        if (!isDatabaseConnected()) {
          logger.info('Database connection lost during embedding generation, reinitializing...');
          await initializeDatabase();
        } else {
          try {
            await getAppDataSource().query('SELECT 1');
          } catch {
            logger.warn(
              'DB connection stale after embedding generation for server %s — reconnecting...',
              serverName,
            );
            await reconnectDatabase();
          }
        }

        const currentServer = await getServerDao().findById(serverName);
        if (batch.invalidated || !currentServer || currentServer.enabled === false) {
          logger.log('[Embedding] Discarding stale server batch', { serverName });
          emitProgress(toolEmbeddings.length, 'error');
          return 'discarded';
        }
        const latestServerText = buildServerSearchableText(
          serverName,
          currentServer.description || '',
          normalizeTagList(currentServer.tags),
        );
        const serverMetadataStale = latestServerText !== serverSearchableText;
        if (serverMetadataStale && toolEmbeddings.length === 0) {
          logger.log('[Embedding] Discarding stale server metadata batch', { serverName });
          emitProgress(toolEmbeddings.length, 'error');
          return 'discarded';
        }
        if (serverMetadataStale) {
          logger.log(
            '[Embedding] Skipping stale server row while persisting current tool embeddings',
            { serverName },
          );
        }
        if (configIdentity !== embeddingConfigIdentity(await getSmartRoutingConfig())) {
          throw new Error(
            'Embedding configuration changed during generation; discarding stale batch',
          );
        }

        let dimensionsVerifiedCurrent = false;
        let knownCurrentDimensions: number | undefined;
        const targetDimensions = toolEmbeddings[0]?.embedding.length ?? serverEmbedding.length;
        const shouldCheckLockedDimensions =
          targetDimensions > 0 &&
          ((toolEmbeddings.length === 0 && !serverMetadataStale && serverEmbedding.length > 0) ||
            (options.partial === true && (toolEmbeddings.length > 0 || !serverMetadataStale)));
        if (shouldCheckLockedDimensions) {
          let lockedDimensions = 0;
          let lockedCheckFailed = false;
          let lockedCheckError: unknown;
          try {
            lockedDimensions = await readCurrentDatabaseVectorDimensions({
              throwOnRecordCheckError: true,
            });
          } catch (error) {
            lockedCheckFailed = true;
            lockedCheckError = error;
            logger.warn(
              `[Embedding] [${serverName}] Vector dimension verification failed under mutation lock`,
              { error },
            );
          }

          if (deferredToolsForDimensionCheck.length > 0) {
            if (lockedCheckFailed || lockedDimensions !== serverEmbedding.length) {
              logger.log(
                `[Embedding] [${serverName}] Vector dimensions changed before persistence (${lockedDimensions} -> ${serverEmbedding.length}) — deferring reset until tool embeddings are generated`,
              );
              return 'regenerate_tools';
            }
            dimensionsVerifiedCurrent = true;
          } else if (options.partial) {
            if (lockedCheckFailed) {
              throw lockedCheckError;
            }
            if (lockedDimensions > 0 && lockedDimensions !== targetDimensions) {
              if (toolEmbeddings.length === 0) {
                logger.warn(
                  `[Embedding] [${serverName}] Leaving metadata-only refresh pending on dimension mismatch (${lockedDimensions} -> ${targetDimensions}) to avoid clearing the shared tool index`,
                );
                return 'defer_metadata_refresh';
              }
              logger.warn(
                `[Embedding] [${serverName}] Discarding partial tool sync on dimension mismatch (${lockedDimensions} -> ${targetDimensions}) to avoid clearing the shared tool index`,
              );
              return 'discarded';
            }
            if (lockedDimensions === targetDimensions) {
              dimensionsVerifiedCurrent = true;
            } else {
              // Empty index (`lockedDimensions === 0`): reuse the probe result for initial setup.
              knownCurrentDimensions = 0;
            }
          }
        }

        const vectorRepository = getRepositoryFactory(
          'vectorEmbeddings',
        )() as VectorEmbeddingRepository;

        // Check DB vector dimensions exactly once for the whole batch (all embeddings
        // produced by the same model always share the same dimension count).
        if (
          !dimensionsVerifiedCurrent &&
          (toolEmbeddings.length > 0 || (!serverMetadataStale && serverEmbedding.length > 0))
        ) {
          vectorDimensionsReset = await checkDatabaseVectorDimensions(
            toolEmbeddings[0]?.embedding.length ?? serverEmbedding.length,
            knownCurrentDimensions,
          );
        }

        for (const { tool, searchableText, embedding } of toolEmbeddings) {
          await vectorRepository.saveEmbedding(
            'tool',
            `${serverName}:${tool.name}`,
            searchableText,
            embedding,
            {
              serverName,
              toolName: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              toolSetHash: expectedToolSetHash,
            },
            persistedEmbeddingModel,
          );
        }

        // Remove stale tool embeddings left over from previously-removed tools.
        // Without this, count(existing) > count(expected) and the skip check on the
        // next restart would always fail, forcing a full re-generation every time.
        if (!options.partial && toolEmbeddings.length > 0) {
          const currentContentIds = toolEmbeddings.map(({ tool }) => `${serverName}:${tool.name}`);
          const staleCount = await vectorRepository.deleteStaleToolEmbeddings(
            serverName,
            currentContentIds,
            persistedEmbeddingModel,
          );
          if (staleCount > 0) {
            logger.log(
              `[Embedding] [${serverName}] Removed ${staleCount} stale tool embedding(s)`,
            );
          }
        }

        if (!serverMetadataStale) {
          await vectorRepository.saveEmbedding(
            'server',
            serverName,
            serverSearchableText,
            serverEmbedding,
            {
              serverName,
              description: serverDescription,
              ...(serverTags.length > 0 ? { tags: serverTags } : {}),
            },
            persistedEmbeddingModel,
          );
        }

        return 'persisted';
      });

    let persistOutcome = await persistBatch();
    if (persistOutcome === 'regenerate_tools') {
      tools = deferredToolsForDimensionCheck;
      deferredToolsForDimensionCheck = [];
      await generateToolEmbeddings();
      persistOutcome = await persistBatch();
    }
    if (persistOutcome === 'defer_metadata_refresh') {
      deferredServerMetadataRefreshes.add(serverName);
      return false;
    }
    if (persistOutcome !== 'persisted') return false;

    emitProgress(toolEmbeddings.length, 'completed');

    if (vectorDimensionsReset && !options.inFullResync) {
      triggerFullEmbeddingResync(`Vector dimensions changed while syncing server "${serverName}"`);
    }

    logger.log('Saved tool embeddings', safeStringify({ serverName, toolCount: tools.length }));
    return true;
  } catch (error) {
    if (shouldReport && !progressErrorEmitted) {
      emitProgress(lastProgressCurrent, 'error');
    }
    logger.error('Error saving tool embeddings', safeStringify({ serverName, error }));
    throw error;
  } finally {
    batches.delete(batch);
    if (batches.size === 0) activeEmbeddingBatches.delete(serverName);
  }
};

export type VectorToolSearchHit = {
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: any;
  /** Ranking score: tool similarity blended with its server's similarity. */
  similarity: number;
  /** Raw query-to-tool cosine similarity, the value the threshold is applied to. */
  toolSimilarity: number;
  searchableText: string;
};

export type DetailedVectorToolSearchHit = VectorToolSearchHit & { sqlRank: number };

/**
 * Search for tools using vector similarity
 * @param query Search query text
 * @param limit Maximum number of results to return
 * @param threshold Similarity threshold (0-1)
 * @param serverNames Optional array of server names to filter by
 */
export const searchToolsByVector = async (
  query: string,
  limit: number = 10,
  threshold: number = 0.7,
  serverNames?: string[],
  allowedToolIds?: string[],
): Promise<VectorToolSearchHit[]> => {
  const { results } = await searchVectorTools(
    'legacy',
    query,
    limit,
    threshold,
    serverNames,
    allowedToolIds,
  );
  return results.map(({ sqlRank: _sqlRank, ...hit }) => hit);
};

/** Preserve the zero-based SQL position before server reranking for window restoration. */
export const searchToolsByVectorDetailed = (
  query: string,
  limit = 10,
  threshold = 0.7,
  serverNames?: string[],
  allowedToolIds?: string[],
) => searchVectorTools('detailed', query, limit, threshold, serverNames, allowedToolIds);

const searchVectorTools = async (
  mode: 'legacy' | 'detailed',
  query: string,
  limit: number,
  threshold: number,
  serverNames?: string[],
  allowedToolIds?: string[],
): Promise<{ status: VectorSearchStatus; results: DetailedVectorToolSearchHit[] }> => {
  if (allowedToolIds?.length === 0) return { status: 'ok', results: [] };
  try {
    const vectorRepository = getRepositoryFactory(
      'vectorEmbeddings',
    )() as VectorEmbeddingRepository;
    const searchConfig = await getSmartRoutingConfig();
    const queryEmbedding = await generateEmbedding(query, 'query', searchConfig);
    const model = resolvePersistedModel(searchConfig);

    // Scope the search in SQL, not after the fact: `limit` has to count rows the
    // caller can actually use. Embeddings are keyed per server, and the same tool
    // set is usually present under several server entries (a read-only entry, a
    // write twin, per-user copies), so a group-scoped search that filtered only
    // in JS spent most of its budget on rows it was about to discard — and could
    // legitimately return nothing while good matches sat well above the
    // threshold. The JS filter below stays as a safety net for rows whose
    // metadata serverName disagrees with their content_id.
    const scopedServerNames = serverNames && serverNames.length > 0 ? serverNames : undefined;

    // Legacy callers historically blend even fallback rows. Older repositories lack status.
    const search = async (...args: Parameters<VectorEmbeddingRepository['searchSimilar']>) => {
      if (mode === 'detailed' && vectorRepository.searchSimilarWithStatus) {
        return vectorRepository.searchSimilarWithStatus(...args);
      }
      return { status: 'ok' as const, results: await vectorRepository.searchSimilar(...args) };
    };
    const [toolResults, serverResults] = await Promise.all([
      search(queryEmbedding, limit, threshold, ['tool'], scopedServerNames, allowedToolIds, model),
      search(queryEmbedding, 50, 0.1, ['server'], scopedServerNames, undefined, model),
    ]);

    const allowedServerNames = scopedServerNames ? new Set(scopedServerNames) : null;
    const serverScoreMap = new Map<string, number>();

    const canBlend = toolResults.status === 'ok' && serverResults.status === 'ok';
    for (const result of canBlend ? serverResults.results : []) {
      const parsedMetadata = parseEmbeddingMetadata(result.embedding?.metadata);
      const resultServerName = parsedMetadata?.serverName || result.embedding?.content_id;

      if (!resultServerName || (allowedServerNames && !allowedServerNames.has(resultServerName))) {
        continue;
      }

      const existingScore = serverScoreMap.get(resultServerName) ?? Number.NEGATIVE_INFINITY;
      if (result.similarity > existingScore) {
        serverScoreMap.set(resultServerName, result.similarity);
      }
    }

    const results = toolResults.results
      .flatMap<DetailedVectorToolSearchHit>((result, sqlRank) => {
        const parsedMetadata = parseEmbeddingMetadata(result.embedding?.metadata);
        if (
          allowedServerNames &&
          (!parsedMetadata?.serverName || !allowedServerNames.has(parsedMetadata.serverName))
        ) {
          return [];
        }

        if (parsedMetadata?.serverName && parsedMetadata?.toolName) {
          const serverSimilarityBoost = serverScoreMap.get(parsedMetadata.serverName);
          return {
            sqlRank,
            serverName: parsedMetadata.serverName,
            toolName: parsedMetadata.toolName,
            description: parsedMetadata.description || '',
            inputSchema: parsedMetadata.inputSchema || {},
            similarity:
              serverSimilarityBoost !== undefined
                ? result.similarity * 0.8 + serverSimilarityBoost * 0.2
                : result.similarity,
            toolSimilarity: result.similarity,
            searchableText: result.embedding.text_content,
          };
        }

        // Extract tool info from text_content if metadata is not available or parsing failed
        const textContent = result.embedding?.text_content || '';

        // Extract toolName (first word of text_content)
        const toolNameMatch = textContent.match(/^(\S+)/);
        const toolName = toolNameMatch ? toolNameMatch[1] : '';

        // Extract serverName from toolName if it follows the pattern "serverName_toolPart"
        const serverNameMatch = toolName.match(/^([^_]+)_/);
        const serverName = serverNameMatch ? serverNameMatch[1] : 'unknown';

        // Extract description (everything after the first word)
        const description = textContent.replace(/^\S+\s*/, '').trim();
        const serverSimilarityBoost = serverScoreMap.get(serverName);

        return {
          sqlRank,
          serverName,
          toolName,
          description,
          inputSchema: {},
          similarity:
            serverSimilarityBoost !== undefined
              ? result.similarity * 0.8 + serverSimilarityBoost * 0.2
              : result.similarity,
          toolSimilarity: result.similarity,
          searchableText: textContent,
        };
      })
      .sort((a, b) => b.similarity - a.similarity || a.sqlRank - b.sqlRank);
    return { status: toolResults.status, results };
  } catch (error) {
    logger.error(
      'Error searching tools by vector',
      mode === 'legacy'
        ? safeStringify({ query, limit, threshold, error })
        : summarizeErrorForLogging(error),
    );
    return { status: 'error', results: [] };
  }
};

/**
 * Get all available tools in vector database
 * @param serverNames Optional array of server names to filter by
 */
export const getAllVectorizedTools = async (
  serverNames?: string[],
): Promise<
  Array<{
    serverName: string;
    toolName: string;
    description: string;
    inputSchema: any;
  }>
> => {
  try {
    const smartRoutingConfig = await getSmartRoutingConfig();
    const config = await getLlmProviderConfig();
    const vectorRepository = getRepositoryFactory(
      'vectorEmbeddings',
    )() as VectorEmbeddingRepository;

    // Try to determine what dimension our database is using
    let dimensionsToUse = getDimensionsForModel(
      config.embeddingModel,
      smartRoutingConfig.embeddingDimensions,
    ); // Default based on the model selected

    try {
      const result = await getAppDataSource().query(`
        SELECT atttypmod as dimensions
        FROM pg_attribute 
        WHERE attrelid = 'vector_embeddings'::regclass 
        AND attname = 'embedding'
      `);

      if (result && result.length > 0 && result[0].dimensions) {
        const rawValue = result[0].dimensions;

        if (rawValue === -1) {
          // No type modifier specified
          dimensionsToUse = getDimensionsForModel(
            config.embeddingModel,
            smartRoutingConfig.embeddingDimensions,
          );
        } else {
          // For this version of pgvector, atttypmod stores the dimension value directly
          dimensionsToUse = rawValue;
        }
      }
    } catch (error: any) {
      logger.warn('Could not determine vector dimensions from database', {
        error: error?.message,
      });
    }

    // Get all tool embeddings
    const results = await vectorRepository.searchSimilar(
      new Array(dimensionsToUse).fill(0), // Zero vector with dimensions matching the database
      1000, // Large limit
      -1, // No threshold (get all)
      ['tool'],
    );

    // Filter by server names if provided
    let filteredResults = results;
    if (serverNames && serverNames.length > 0) {
      filteredResults = results.filter((result) => {
        if (typeof result.embedding.metadata === 'string') {
          try {
            const parsedMetadata = JSON.parse(result.embedding.metadata);
            return serverNames.includes(parsedMetadata.serverName);
          } catch (error) {
            return false;
          }
        }
        return false;
      });
    }

    // Transform results
    return filteredResults.map((result) => {
      if (typeof result.embedding.metadata === 'string') {
        try {
          const parsedMetadata = JSON.parse(result.embedding.metadata);
          return {
            serverName: parsedMetadata.serverName,
            toolName: parsedMetadata.toolName,
            description: parsedMetadata.description,
            inputSchema: parsedMetadata.inputSchema,
          };
        } catch (error) {
          logger.error('Error parsing vector embedding metadata string', safeStringify({ error }));
          return {
            serverName: 'unknown',
            toolName: 'unknown',
            description: '',
            inputSchema: {},
          };
        }
      }
      return {
        serverName: 'unknown',
        toolName: 'unknown',
        description: '',
        inputSchema: {},
      };
    });
  } catch (error) {
    logger.error('Error getting all vectorized tools', safeStringify({ error, serverNames }));
    return [];
  }
};

/**
 * Remove tool and server embeddings for a server
 * @param serverName Server name
 */
export const removeServerToolEmbeddings = async (serverName: string): Promise<void> => {
  deferredServerMetadataRefreshes.delete(serverName);
  invalidateEmbeddingBatches(serverName);
  await withEmbeddingMutation(async () => {
    try {
      const smartRoutingConfig = await getSmartRoutingConfig();
      if (!smartRoutingConfig.dbUrl && !process.env.DB_URL) {
        logger.warn('Skipping embedding cleanup because DB URL is not configured', {
          serverName,
        });
        return;
      }

      // Ensure database is initialized before using repository
      if (!isDatabaseConnected()) {
        logger.info('Database not initialized, initializing...');
        await initializeDatabase();
      }

      const vectorRepository = getRepositoryFactory(
        'vectorEmbeddings',
      )() as VectorEmbeddingRepository;

      const removedCount = await vectorRepository.deleteByServerName(serverName);
      logger.log('Removed server embeddings', safeStringify({ serverName, removedCount }));
    } catch (error) {
      logger.error('Error removing server embeddings', safeStringify({ serverName, error }));
    }
  });
};

/**
 * Remove the embeddings of specific tools of a server, e.g. tools disabled in
 * its config, without touching its other rows.
 * @param serverName Server name
 * @param toolNames Tool names as cached (`<server><separator><tool>`)
 */
export const removeToolEmbeddings = async (
  serverName: string,
  toolNames: string[],
): Promise<void> => {
  if (toolNames.length === 0) return;
  try {
    const smartRoutingConfig = await getSmartRoutingConfig();
    if (!smartRoutingConfig.dbUrl && !process.env.DB_URL) {
      return;
    }

    if (!isDatabaseConnected()) {
      await initializeDatabase();
    }

    const vectorRepository = getRepositoryFactory(
      'vectorEmbeddings',
    )() as VectorEmbeddingRepository;
    const removedCount = await vectorRepository.deleteToolEmbeddingsByContentIds(
      toolNames.map((toolName) => `${serverName}:${toolName}`),
    );
    if (removedCount > 0) {
      logger.log(`[Embedding] [${serverName}] Removed ${removedCount} disabled tool embedding(s)`);
    }
  } catch (error) {
    logger.error('Error removing tool embeddings', safeStringify({ serverName, toolNames, error }));
  }
};

/**
 * Sync all server tools embeddings when smart routing is first enabled
 * This function will scan all currently connected servers and save their tools as vector embeddings.
 * Personal-credential servers never connect globally; `resyncCredentialServers` covers them.
 */
export const syncAllServerToolsEmbeddings = async (): Promise<void> => {
  try {
    logger.log('Starting synchronization of all server tool embeddings');

    // Import getServersInfo to get all server information
    const { getServersInfo } = await import('./mcpService.js');

    const servers = await getServersInfo();
    const retryMetadataServers = [...deferredServerMetadataRefreshes];
    deferredServerMetadataRefreshes.clear();
    const syncedServerNames = new Set<string>();
    let needDimensionCheck = true;
    let dimensionsMigratedOrVerified = false;
    let totalToolsSynced = 0;
    let serversSynced = 0;

    for (const server of servers) {
      // Tools that depend on who is looking are synced below, from every user's list.
      if (hasPersonalAuthentication(server.config) || isRouteOverPersonalPrimary(server, servers)) {
        continue;
      }
      if (server.status === 'connected' && server.tools && server.tools.length > 0) {
        try {
          logger.log('Syncing tool embeddings for server', {
            serverName: server.name,
            toolCount: server.tools.length,
          });
          const persisted = await saveToolsAsVectorEmbeddingsInternal(server.name, server.tools, {
            verifyDimensions: needDimensionCheck,
            inFullResync: true,
          });
          if (persisted) {
            needDimensionCheck = false;
            dimensionsMigratedOrVerified = true;
            syncedServerNames.add(server.name);
          }
          totalToolsSynced += server.tools.length;
          serversSynced++;
        } catch (error) {
          logger.warn(
            `[EMBED_SYNC_ERROR] Failed to sync tool embeddings for server "${server.name}"`,
          );
          logger.error(
            'Failed to sync tool embeddings for server',
            safeStringify({
              serverName: server.name,
              error,
            }),
          );
        }
      } else if (server.status === 'connected' && (!server.tools || server.tools.length === 0)) {
        logger.log(
          'Connected server has no tools to sync',
          safeStringify({ serverName: server.name }),
        );
      } else {
        logger.log('Skipping server during tool embedding sync', {
          serverName: server.name,
          status: server.status,
        });
      }
    }

    const pendingMetadataRetries = retryMetadataServers.filter(
      (name) => !syncedServerNames.has(name),
    );
    if (pendingMetadataRetries.length > 0) {
      const activeServerNames = new Set(servers.map((server) => server.name));
      if (dimensionsMigratedOrVerified) {
        for (const serverName of pendingMetadataRetries) {
          try {
            await saveToolsAsVectorEmbeddingsInternal(serverName, [], {
              partial: true,
              serverMetadataOnly: true,
              inFullResync: true,
            });
          } catch (error) {
            if (activeServerNames.has(serverName)) {
              deferredServerMetadataRefreshes.add(serverName);
            }
            logger.warn(
              `[EMBED_SYNC_ERROR] Failed to retry deferred metadata embedding for server "${serverName}"`,
            );
            logger.error(
              'Failed to retry deferred server metadata embedding',
              safeStringify({ serverName, error }),
            );
          }
        }
      } else {
        for (const serverName of pendingMetadataRetries) {
          if (activeServerNames.has(serverName)) {
            deferredServerMetadataRefreshes.add(serverName);
          }
        }
        logger.warn(
          '[Embedding] Deferred server metadata refresh(es) remain pending because no connected server was available to verify or migrate vector dimensions',
          { servers: pendingMetadataRetries },
        );
      }
    }

    if (
      servers.some((server) => server.enabled !== false && hasPersonalAuthentication(server.config))
    ) {
      // Not awaited: it connects as each user, and its writes are queued behind this resync.
      const { resyncCredentialServers } = await import('./credentialServerIndexService.js');
      void resyncCredentialServers().catch((error) => {
        logger.error('[EMBED_SYNC_ERROR] Failed to resync personal-credential servers', {
          error: summarizeErrorForLogging(error),
        });
      });
    }

    logger.log('Completed smart routing tool embedding sync', {
      totalToolsSynced,
      serversSynced,
    });
  } catch (error) {
    logger.error('Error during smart routing tool embedding synchronization', { error });
    throw error;
  }
};

/**
 * Check database vector dimensions and ensure compatibility
 * @param dimensionsNeeded The number of dimensions required
 * @returns Promise that resolves when check is complete
 */
async function readCurrentDatabaseVectorDimensions(options?: {
  throwOnRecordCheckError?: boolean;
}): Promise<number> {
  if (!getAppDataSource().isInitialized) {
    logger.info('Database not initialized, initializing...');
    await initializeDatabase();
  }

  // Check current vector dimension in the database
  // First try to get vector type info directly
  let vectorTypeInfo;
  try {
    vectorTypeInfo = await getAppDataSource().query(`
      SELECT
        atttypmod,
        format_type(atttypid, atttypmod) as formatted_type
      FROM pg_attribute
      WHERE attrelid = 'vector_embeddings'::regclass
      AND attname = 'embedding'
    `);
  } catch (error) {
    logger.warn('Could not get vector type info, falling back to atttypmod query');
  }

  // Fallback to original query
  const result = await getAppDataSource().query(`
    SELECT atttypmod as dimensions
    FROM pg_attribute
    WHERE attrelid = 'vector_embeddings'::regclass
    AND attname = 'embedding'
  `);

  let currentDimensions = 0;

  // Parse dimensions from result
  if (result && result.length > 0 && result[0].dimensions) {
    if (vectorTypeInfo && vectorTypeInfo.length > 0) {
      // Try to extract dimensions from formatted type like "vector(1024)"
      const match = vectorTypeInfo[0].formatted_type?.match(/vector\((\d+)\)/);
      if (match) {
        currentDimensions = parseInt(match[1]);
      }
    }

    // If we couldn't extract from formatted type, use the atttypmod value directly
    if (currentDimensions === 0) {
      const rawValue = result[0].dimensions;

      if (rawValue === -1) {
        // No type modifier specified
        currentDimensions = 0;
      } else {
        // For this version of pgvector, atttypmod stores the dimension value directly
        currentDimensions = rawValue;
      }
    }
  }

  // Also check the dimensions stored in actual records for validation
  try {
    const recordCheck = await getAppDataSource().query(`
      SELECT dimensions, model, COUNT(*) as count
      FROM vector_embeddings
      GROUP BY dimensions, model
      ORDER BY count DESC
      LIMIT 5
    `);

    if (recordCheck && recordCheck.length > 0) {
      // If we couldn't determine dimensions from schema, use the most common dimension from records
      if (currentDimensions === 0 && recordCheck[0].dimensions) {
        currentDimensions = recordCheck[0].dimensions;
      }
    }
  } catch (error) {
    logger.warn('Could not check vector dimensions from actual records', { error });
    if (currentDimensions === 0 && options?.throwOnRecordCheckError) {
      throw error;
    }
  }

  return currentDimensions;
}

/**
 * Check database vector dimensions and dynamically adjust if needed
 * @param dimensionsNeeded Required number of dimensions
 * @returns Promise that resolves when check is complete
 */
async function checkDatabaseVectorDimensions(
  dimensionsNeeded: number,
  knownCurrentDimensions?: number,
): Promise<boolean> {
  try {
    const currentDimensions =
      knownCurrentDimensions !== undefined
        ? knownCurrentDimensions
        : await readCurrentDatabaseVectorDimensions();

    // If no dimensions are set or they don't match what we need, handle the mismatch
    if (currentDimensions === 0 || currentDimensions !== dimensionsNeeded) {
      logger.log('Vector dimensions mismatch detected', {
        currentDimensions,
        dimensionsNeeded,
      });

      if (currentDimensions === 0) {
        logger.log('Setting up vector dimensions for the first time...');
      } else {
        logger.log('Dimension mismatch detected. Clearing existing incompatible vector data...');

        // Clear all existing vector embeddings with mismatched dimensions
        await clearMismatchedVectorData(dimensionsNeeded);
      }

      // Drop any existing index BEFORE altering the column type.
      // This is required because PostgreSQL attempts to rebuild the index
      // automatically during ALTER COLUMN, which fails when the new dimensions
      // exceed the vector type HNSW limit (2000). For example, switching from
      // 100-dimensional (fallback) to 3072-dimensional (gemini-embedding-001 or
      // text-embedding-3-large) vectors would trigger error code 54000 from
      // hnswbuild.c without this pre-emptive drop.
      try {
        await getAppDataSource().query(`DROP INDEX IF EXISTS idx_vector_embeddings_embedding;`);
      } catch (dropError: any) {
        logger.warn('Could not drop existing vector index before ALTER', {
          error: dropError?.message,
        });
      }

      // Alter the column type with the new dimensions
      // Use halfvec for dimensions > 2000, vector otherwise
      const vectorType = dimensionsNeeded <= VECTOR_MAX_DIMENSIONS ? 'vector' : 'halfvec';
      logger.log('Using vector storage type for configured dimensions', {
        vectorType,
        dimensionsNeeded,
      });

      await getAppDataSource().query(`
        ALTER TABLE vector_embeddings 
        ALTER COLUMN embedding TYPE ${vectorType}(${dimensionsNeeded});
      `);

      // Create appropriate vector index using the helper function
      const result = await createVectorIndex(getAppDataSource(), dimensionsNeeded);
      if (!result.success) {
        logger.log('Continuing without optimized vector index...');
      }

      logger.log('Successfully configured vector dimensions', { dimensionsNeeded });
      // Only signal that a full resync is needed when existing data was cleared due
      // to a real dimension change. When currentDimensions === 0 it is a first-time
      // setup — there are no stale embeddings to re-generate.
      return currentDimensions !== 0;
    }

    return false;
  } catch (error: any) {
    logger.error('Error checking or updating vector dimensions', { error });
    throw new Error(`Vector dimension check failed: ${error?.message || 'Unknown error'}`, {
      cause: error,
    });
  }
}

/**
 * Clear vector embeddings with mismatched dimensions
 * @param expectedDimensions The expected dimensions
 * @returns Promise that resolves when cleanup is complete
 */
async function clearMismatchedVectorData(expectedDimensions: number): Promise<void> {
  try {
    logger.log(
      `Clearing vector embeddings with dimensions different from ${expectedDimensions}...`,
    );

    // Delete all embeddings that don't match the expected dimensions
    await getAppDataSource().query(
      `
      DELETE FROM vector_embeddings 
      WHERE dimensions != $1
    `,
      [expectedDimensions],
    );

    logger.log('Successfully cleared mismatched vector embeddings');
  } catch (error: any) {
    logger.error('Error clearing mismatched vector data:', error);
    throw error;
  }
}
