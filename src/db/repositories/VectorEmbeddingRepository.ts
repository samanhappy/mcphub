import { VectorEmbedding } from '../entities/VectorEmbedding.js';
import BaseRepository from './BaseRepository.js';
import { getAppDataSource } from '../connection.js';
import { logger } from '../../utils/logger.js';

// Escape special characters for SQL LIKE patterns.
// This is used in methods that filter by content_id with a prefix,
// to ensure that server names with special characters don't break the query.
const escapeLikePattern = (value: string): string => value.replace(/([\\%_])/g, '\\$1');

export type VectorSearchStatus = 'ok' | 'degraded' | 'error';

export class VectorEmbeddingRepository extends BaseRepository<VectorEmbedding> {
  constructor() {
    super(VectorEmbedding);
  }

  /**
   * Find by content type and ID
   * @param contentType Content type
   * @param contentId Content ID
   */
  async findByContentIdentity(
    contentType: string,
    contentId: string,
  ): Promise<VectorEmbedding | null> {
    return this.repository.findOneBy({
      content_type: contentType,
      content_id: contentId,
    });
  }

  /**
   * Check whether a row exists with a non-null embedding, using raw SQL to
   * avoid TypeORM silently deserializing the pgvector column as null.
   * Returns { hasEmbedding, model, text_content } or null if no row found.
   */
  async findEmbeddingStatus(
    contentType: string,
    contentId: string,
  ): Promise<{ model: string; text_content: string; hasEmbedding: boolean } | null> {
    const rows: Array<{ model: string; text_content: string; has_embedding: boolean | string }> =
      await getAppDataSource().query(
        `SELECT model, text_content, (embedding IS NOT NULL) AS has_embedding
         FROM vector_embeddings
         WHERE content_type = $1 AND content_id = $2
         LIMIT 1`,
        [contentType, contentId],
      );
    if (!rows || rows.length === 0) return null;
    return {
      model: rows[0].model,
      text_content: rows[0].text_content,
      hasEmbedding: rows[0].has_embedding === true || rows[0].has_embedding === 't',
    };
  }

  /**
   * Create or update an embedding for content
   * @param contentType Content type
   * @param contentId Content ID
   * @param textContent Text content to embed
   * @param embedding Vector embedding
   * @param metadata Additional metadata
   * @param model Model used to create the embedding
   */
  async saveEmbedding(
    contentType: string,
    contentId: string,
    textContent: string,
    embedding: number[],
    metadata: Record<string, any> = {},
    model = 'default',
  ): Promise<VectorEmbedding> {
    this.validateEmbedding(embedding, contentType, contentId);

    // TypeORM cannot serialize the pgvector `vector` column type — it silently
    // stores NULL when the entity is saved through the ORM. Bypass TypeORM
    // entirely and use a single atomic INSERT ... ON CONFLICT DO UPDATE so that
    // the embedding column is always written correctly without a race-prone
    // SELECT-then-INSERT/UPDATE pattern.
    const rawEmbedding = this.formatEmbeddingForPgVector(embedding);
    const metadataJson = JSON.stringify(metadata);

    const [row] = await getAppDataSource().query(
      `INSERT INTO vector_embeddings
         (content_type, content_id, text_content, embedding, dimensions, metadata, model, created_at, updated_at)
       VALUES ($1, $2, $3, $4::vector, $5, $6, $7, NOW(), NOW())
       ON CONFLICT (content_type, content_id) DO UPDATE
         SET text_content = EXCLUDED.text_content,
             embedding     = EXCLUDED.embedding,
             dimensions    = EXCLUDED.dimensions,
             metadata      = EXCLUDED.metadata,
             model         = EXCLUDED.model,
             updated_at    = NOW()
       RETURNING id,
                 created_at,
                 embedding IS NOT NULL AS has_embedding,
                 vector_dims(embedding) AS persisted_dimensions`,
      [contentType, contentId, textContent, rawEmbedding, embedding.length, metadataJson, model],
    );

    if (!row) {
      throw new Error(
        `Embedding write for ${contentType} "${contentId}" did not return a persisted row`,
      );
    }

    const hasEmbedding = row.has_embedding === true || row.has_embedding === 't';
    if (!hasEmbedding) {
      throw new Error(`Embedding for ${contentType} "${contentId}" was persisted as NULL`);
    }

    const persistedDimensions = Number(row.persisted_dimensions);
    if (persistedDimensions !== embedding.length) {
      throw new Error(
        `Embedding for ${contentType} "${contentId}" persisted with ${String(
          row.persisted_dimensions,
        )} dimensions; expected ${embedding.length}`,
      );
    }

    const result = new VectorEmbedding();
    result.id = row.id;
    result.content_type = contentType;
    result.content_id = contentId;
    result.text_content = textContent;
    result.dimensions = embedding.length;
    result.metadata = metadata;
    result.model = model;
    return result;
  }

  /**
   * Build the `content_id` predicate that restricts a search to a set of
   * servers. Embeddings are keyed by server: tools as `<serverName>:<toolName>`
   * and the server-level row as `<serverName>`, so one predicate covers both
   * content types. Returns undefined when no restriction applies.
   */
  private buildServerScopeFilter(
    serverNames: string[],
  ): { clause: string; parameters: Record<string, unknown> } | undefined {
    const names = serverNames.filter((name) => typeof name === 'string' && name.length > 0);
    if (names.length === 0) {
      return undefined;
    }
    const parameters: Record<string, unknown> = { scopedServerNames: names };
    const clauses = ['vector_embedding.content_id IN (:...scopedServerNames)'];
    names.forEach((name, index) => {
      const key = `scopedServerPrefix${index}`;
      parameters[key] = `${escapeLikePattern(name)}:%`;
      clauses.push(`vector_embedding.content_id LIKE :${key} ESCAPE '\\'`);
    });
    return { clause: `(${clauses.join(' OR ')})`, parameters };
  }

  /**
   * Search for similar embeddings using cosine similarity
   * @param embedding Vector embedding to search against
   * @param limit Maximum number of results (default: 10)
   * @param threshold Similarity threshold (default: 0.7)
   * @param contentTypes Optional content types to filter by
   * @param serverNames Optional server names to restrict the search to. Applied
   *   in SQL so that `limit` counts rows the caller can actually use.
   */
  async searchSimilar(
    embedding: number[],
    limit = 10,
    threshold = 0.7,
    contentTypes?: string[],
    serverNames?: string[],
    contentIds?: string[],
    model?: string,
  ): Promise<Array<{ embedding: VectorEmbedding; similarity: number }>> {
    return this.searchSimilarWithStatus(
      embedding,
      limit,
      threshold,
      contentTypes,
      serverNames,
      contentIds,
      model,
    ).then((r) => r.results);
  }

  /** Only the query path distinguishes placeholder scores from real cosine similarities. */
  async searchSimilarWithStatus(
    embedding: number[],
    limit = 10,
    threshold = 0.7,
    contentTypes?: string[],
    serverNames?: string[],
    contentIds?: string[],
    model?: string,
  ): Promise<{
    status: VectorSearchStatus;
    results: Array<{ embedding: VectorEmbedding; similarity: number }>;
  }> {
    if (contentIds?.length === 0) return { status: 'ok', results: [] };
    const serverScope = serverNames ? this.buildServerScopeFilter(serverNames) : undefined;
    try {
      // Try using vector similarity operator first
      try {
        // Build query with vector operators
        const similarity = model
          ? 'CASE WHEN vector_embedding.model = :model THEN 1 - (vector_embedding.embedding <=> :embedding) END'
          : '1 - (vector_embedding.embedding <=> :embedding)';
        let query = getAppDataSource()
          .createQueryBuilder()
          .select('vector_embedding.*')
          .addSelect(`${similarity} AS similarity`)
          .from(VectorEmbedding, 'vector_embedding')
          .where(`${similarity} > :threshold`)
          .orderBy('similarity', 'DESC')
          // Keep the same prefix when hybrid search expands the SQL window.
          .addOrderBy('vector_embedding.id', 'ASC')
          .limit(limit)
          .setParameter(
            'embedding',
            Array.isArray(embedding) ? `[${embedding.join(',')}]` : embedding,
          )
          .setParameter('threshold', threshold);

        if (model) query = query.setParameter('model', model);

        // Add content type filter if provided
        if (contentTypes && contentTypes.length > 0) {
          query = query
            .andWhere('vector_embedding.content_type IN (:...contentTypes)')
            .setParameter('contentTypes', contentTypes);
        }

        // Restrict to the requested servers before the limit is applied
        if (serverScope) {
          query = query.andWhere(serverScope.clause, serverScope.parameters);
        }

        if (contentIds)
          query = query.andWhere('vector_embedding.content_id IN (:...allowedContentIds)', {
            allowedContentIds: contentIds,
          });

        if (model) query = query.andWhere('vector_embedding.model = :model', { model });

        // Execute query
        const results = await query.getRawMany();

        return {
          status: 'ok',
          results: results.map((row) => ({
            embedding: this.mapRawToEntity(row),
            similarity: parseFloat(row.similarity),
          })),
        };
      } catch (vectorError) {
        logger.warn(
          'Vector similarity search failed, falling back to basic filtering:',
          vectorError,
        );

        // Fallback to just getting the records by content type
        let query = this.repository.createQueryBuilder('vector_embedding');

        // Add content type filter if provided
        if (contentTypes && contentTypes.length > 0) {
          query = query
            .where('vector_embedding.content_type IN (:...contentTypes)')
            .setParameter('contentTypes', contentTypes);
        }

        // Restrict to the requested servers before the limit is applied
        if (serverScope) {
          query = query.andWhere(serverScope.clause, serverScope.parameters);
        }

        query = query.orderBy('vector_embedding.id', 'ASC').take(limit);

        if (contentIds)
          query = query.andWhere('vector_embedding.content_id IN (:...allowedContentIds)', {
            allowedContentIds: contentIds,
          });

        if (model) query = query.andWhere('vector_embedding.model = :model', { model });

        // Execute query
        const results = await query.getMany();

        return {
          status: 'degraded',
          results: results.map((entity) => ({ embedding: entity, similarity: 0.5 })),
        };
      }
    } catch (error) {
      logger.error('Error during vector search:', error);
      return { status: 'error', results: [] };
    }
  }

  /**
   * Search by text using vector similarity
   * @param text Text to search for
   * @param getEmbeddingFunc Function to convert text to embedding
   * @param limit Maximum number of results
   * @param threshold Similarity threshold
   * @param contentTypes Optional content types to filter by
   * @param serverNames Optional server names to restrict the search to
   */
  async searchByText(
    text: string,
    getEmbeddingFunc: (text: string) => Promise<number[]>,
    limit = 10,
    threshold = 0.7,
    contentTypes?: string[],
    serverNames?: string[],
  ): Promise<Array<{ embedding: VectorEmbedding; similarity: number }>> {
    try {
      // Get embedding for the search text
      const embedding = await getEmbeddingFunc(text);

      // Search by embedding
      return this.searchSimilar(embedding, limit, threshold, contentTypes, serverNames);
    } catch (error) {
      logger.error('Error searching by text:', error);
      return [];
    }
  }

  /**
   * Count tool embeddings for a specific server that were generated with a given model.
   * Used to determine whether embeddings are already up-to-date before regenerating.
   * @param serverName Server name
   * @param model Embedding model identifier
   * @returns Number of matching embeddings
   */
  async countByServerNameAndModel(serverName: string, model: string): Promise<number> {
    const prefix = `${escapeLikePattern(serverName)}:%`;

    return this.repository
      .createQueryBuilder('ve')
      .where('ve.content_type = :ct', { ct: 'tool' })
      .andWhere("ve.content_id LIKE :prefix ESCAPE '\\'", { prefix })
      .andWhere('ve.model = :model', { model })
      .getCount();
  }

  /**
   * Return tool embedding identities for a specific server and model.
   * Used by skip-check logic to verify exact tool IDs and tool-set hash.
   */
  async getToolIdentityByServerNameAndModel(
    serverName: string,
    model: string,
  ): Promise<Array<{ contentId: string; toolSetHash?: string; textContent?: string }>> {
    // Use raw SQL to bypass TypeORM's entity mapping for pgvector columns.
    // TypeORM's QueryBuilder with getMany() and .andWhere('ve.embedding IS NOT NULL')
    // on a vector-type column may silently return 0 rows due to type-mapping issues.
    const prefix = `${escapeLikePattern(serverName)}:%`;

    const rows: Array<{ content_id: string; metadata: unknown; text_content: string | null }> =
      await getAppDataSource().query(
        `SELECT content_id, metadata, text_content
       FROM vector_embeddings
       WHERE content_type = $1
         AND content_id LIKE $2 ESCAPE '\\'
         AND model = $3
         AND embedding IS NOT NULL`,
        ['tool', prefix, model],
      );

    return rows.map((row) => {
      const rawMeta = row.metadata;
      const meta: Record<string, unknown> | null =
        rawMeta == null
          ? null
          : typeof rawMeta === 'object'
            ? (rawMeta as Record<string, unknown>)
            : (() => {
                try {
                  return JSON.parse(String(rawMeta)) as Record<string, unknown>;
                } catch {
                  return null;
                }
              })();
      return {
        contentId: row.content_id,
        toolSetHash: meta?.toolSetHash?.toString(),
        textContent: row.text_content ?? undefined,
      };
    });
  }

  /**
   * Delete tool embeddings for a server that are no longer in the current tool set.
   * Called after Phase 2 saves to remove rows left over from previously-removed tools.
   * @param serverName Server name
   * @param currentContentIds Full list of content_ids for the current tool set (e.g. "server:tool-name")
   * @param model Embedding model identifier
   * @returns Number of deleted rows
   */
  async deleteStaleToolEmbeddings(
    serverName: string,
    currentContentIds: string[],
    model: string,
  ): Promise<number> {
    if (currentContentIds.length === 0) return 0;
    try {
      const prefix = `${escapeLikePattern(serverName)}:%`;
      // Pass the keep-list as a single text[] array and use unnest() to avoid
      // dynamic SQL and PostgreSQL's 65,535 parameter limit.
      const result = await getAppDataSource().query(
        `DELETE FROM vector_embeddings
         WHERE content_type = $1
           AND content_id LIKE $2 ESCAPE '\\'
           AND model = $3
           AND content_id NOT IN (SELECT unnest($4::text[]))`,
        ['tool', prefix, model, currentContentIds],
      );
      return result.rowCount ?? 0;
    } catch (error) {
      logger.error('Error deleting stale tool embeddings for server', serverName, error);
      return 0;
    }
  }

  /**
   * Delete specific tool embeddings, e.g. tools that were disabled.
   * @param contentIds content_ids of the tools to delete (e.g. "server:tool-name")
   * @returns Number of deleted rows
   */
  async deleteToolEmbeddingsByContentIds(contentIds: string[]): Promise<number> {
    if (contentIds.length === 0) return 0;
    try {
      const result = await getAppDataSource().query(
        `DELETE FROM vector_embeddings
         WHERE content_type = $1
           AND content_id IN (SELECT unnest($2::text[]))`,
        ['tool', contentIds],
      );
      return result.rowCount ?? result[1] ?? 0;
    } catch (error) {
      logger.error('Error deleting tool embeddings', contentIds, error);
      return 0;
    }
  }

  /**
   * Delete tool and server embeddings for a specific server
   * @param serverName Server name
   * @returns Number of deleted embeddings
   */
  async deleteByServerName(serverName: string): Promise<number> {
    try {
      const prefix = `${escapeLikePattern(serverName)}:%`;

      const result = await this.repository
        .createQueryBuilder()
        .delete()
        .from(VectorEmbedding)
        .where(
          `(content_type = :toolContentType AND content_id LIKE :prefix ESCAPE '\\')
          OR (content_type = :serverContentType AND content_id = :serverName)`,
          {
            toolContentType: 'tool',
            serverContentType: 'server',
            prefix,
            serverName,
          },
        )
        .execute();

      return result.affected || 0;
    } catch (error) {
      logger.error('Error deleting embeddings for server', serverName, error);
      return 0;
    }
  }

  /**
   * Map raw database result to entity
   * @param raw Raw database result
   */
  private mapRawToEntity(raw: any): VectorEmbedding {
    const entity = new VectorEmbedding();
    entity.id = raw.id;
    entity.content_type = raw.content_type;
    entity.content_id = raw.content_id;
    entity.text_content = raw.text_content;
    entity.metadata = raw.metadata;
    entity.embedding = raw.embedding;
    entity.dimensions = raw.dimensions;
    entity.model = raw.model;
    entity.createdAt = raw.created_at;
    entity.updatedAt = raw.updated_at;
    return entity;
  }

  /**
   * Format embedding array for pgvector
   * @param embedding Array of embedding values
   * @returns Properly formatted vector string for pgvector
   */
  private formatEmbeddingForPgVector(embedding: number[]): string {
    return `[${embedding.join(',')}]`;
  }

  /**
   * Validate embedding values before they reach PostgreSQL. Passing null as the
   * vector parameter is valid SQL, so malformed runtime values must fail here
   * instead of silently creating an unusable search index.
   */
  private validateEmbedding(embedding: number[], contentType: string, contentId: string): void {
    const runtimeType =
      embedding && typeof embedding === 'object'
        ? embedding.constructor?.name || 'object'
        : typeof embedding;

    if (!Array.isArray(embedding) || embedding.length === 0) {
      throw new TypeError(
        `Invalid embedding for ${contentType} "${contentId}": expected a non-empty number array, received ${runtimeType}`,
      );
    }

    const invalidIndex = embedding.findIndex(
      (value) => typeof value !== 'number' || !Number.isFinite(value),
    );
    if (invalidIndex >= 0) {
      throw new TypeError(
        `Invalid embedding for ${contentType} "${contentId}": value at index ${invalidIndex} is not a finite number`,
      );
    }
  }
}

export default VectorEmbeddingRepository;
