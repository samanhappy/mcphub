import { VectorEmbedding } from '../entities/VectorEmbedding.js';

const queryMock = jest.fn();
const getRepositoryMock = jest.fn(() => ({}));

type QueryBuilderCall = { clause: string; parameters?: Record<string, unknown> };
const andWhereCalls: QueryBuilderCall[] = [];
const getRawManyMock = jest.fn(async () => [] as unknown[]);
const createQueryBuilderMock = jest.fn(() => {
  const builder: Record<string, unknown> = {};
  for (const method of [
    'select',
    'addSelect',
    'from',
    'where',
    'orderBy',
    'addOrderBy',
    'limit',
    'setParameter',
  ]) {
    builder[method] = jest.fn(() => builder);
  }
  builder.andWhere = jest.fn((clause: string, parameters?: Record<string, unknown>) => {
    andWhereCalls.push({ clause, parameters });
    return builder;
  });
  builder.getRawMany = getRawManyMock;
  return builder;
});

const getAppDataSourceMock = jest.fn(() => ({
  getRepository: getRepositoryMock,
  query: queryMock,
  createQueryBuilder: createQueryBuilderMock,
}));

jest.mock('../connection.js', () => ({
  getAppDataSource: getAppDataSourceMock,
}));

import { VectorEmbeddingRepository } from './VectorEmbeddingRepository.js';

describe('VectorEmbeddingRepository.saveEmbedding', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    ['a typed array', new Float32Array([0.1, 0.2])],
    ['an empty array', []],
    ['an array containing NaN', [0.1, Number.NaN]],
    ['an array containing Infinity', [0.1, Number.POSITIVE_INFINITY]],
  ])('rejects %s before writing', async (_description, embedding) => {
    const repository = new VectorEmbeddingRepository();

    await expect(
      repository.saveEmbedding('tool', 'server:tool', 'searchable text', embedding as number[]),
    ).rejects.toThrow('Invalid embedding for tool "server:tool"');

    expect(queryMock).not.toHaveBeenCalled();
  });

  it('fails when PostgreSQL reports that the vector was persisted as NULL', async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: 'embedding-id',
        created_at: new Date('2026-07-28T00:00:00Z'),
        has_embedding: false,
        persisted_dimensions: null,
      },
    ]);
    const repository = new VectorEmbeddingRepository();

    await expect(
      repository.saveEmbedding('tool', 'server:tool', 'searchable text', [0.1, 0.2]),
    ).rejects.toThrow('Embedding for tool "server:tool" was persisted as NULL');
  });

  it('fails when PostgreSQL does not return the persisted row', async () => {
    queryMock.mockResolvedValueOnce([]);
    const repository = new VectorEmbeddingRepository();

    await expect(
      repository.saveEmbedding('tool', 'server:tool', 'searchable text', [0.1, 0.2]),
    ).rejects.toThrow('Embedding write for tool "server:tool" did not return a persisted row');
  });

  it('fails when PostgreSQL reports an unexpected vector dimension', async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: 'embedding-id',
        created_at: new Date('2026-07-28T00:00:00Z'),
        has_embedding: true,
        persisted_dimensions: 1,
      },
    ]);
    const repository = new VectorEmbeddingRepository();

    await expect(
      repository.saveEmbedding('tool', 'server:tool', 'searchable text', [0.1, 0.2]),
    ).rejects.toThrow('Embedding for tool "server:tool" persisted with 1 dimensions; expected 2');
  });

  it('returns the saved entity after PostgreSQL confirms a non-null vector', async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: 'embedding-id',
        created_at: new Date('2026-07-28T00:00:00Z'),
        has_embedding: true,
        persisted_dimensions: '2',
      },
    ]);
    const repository = new VectorEmbeddingRepository();

    const result = await repository.saveEmbedding(
      'tool',
      'server:tool',
      'searchable text',
      [0.1, 0.2],
      { serverName: 'server' },
      'embedding-model',
    );

    expect(queryMock).toHaveBeenCalledWith(
      expect.stringMatching(
        /embedding IS NOT NULL AS has_embedding,\s+vector_dims\(embedding\) AS persisted_dimensions/,
      ),
      [
        'tool',
        'server:tool',
        'searchable text',
        '[0.1,0.2]',
        2,
        '{"serverName":"server"}',
        'embedding-model',
      ],
    );
    expect(result).toEqual(
      expect.objectContaining<Partial<VectorEmbedding>>({
        id: 'embedding-id',
        content_type: 'tool',
        content_id: 'server:tool',
        dimensions: 2,
        metadata: { serverName: 'server' },
        model: 'embedding-model',
      }),
    );
  });
});

describe('VectorEmbeddingRepository.searchSimilarWithStatus', () => {
  const repository = new VectorEmbeddingRepository();

  it('keeps tied rows in the same order for the original and expanded windows', async () => {
    createQueryBuilderMock.mockClear();
    await repository.searchSimilar([0.1], 1);
    await repository.searchSimilarWithStatus([0.1], 3);
    expect(createQueryBuilderMock).toHaveBeenCalledTimes(2);
    for (const { value: builder } of createQueryBuilderMock.mock.results) {
      expect(builder.orderBy).toHaveBeenCalledWith('similarity', 'DESC');
      expect(builder.addOrderBy).toHaveBeenCalledWith('vector_embedding.id', 'ASC');
    }
  });

  it('keeps a real cosine of 0.5 and an empty SQL result successful', async () => {
    getRawManyMock.mockResolvedValueOnce([{ content_id: 'chat:read', similarity: '0.5' }]);
    expect(await repository.searchSimilarWithStatus([0.1], 1, 0.3)).toMatchObject({
      status: 'ok',
      results: [{ embedding: { content_id: 'chat:read' }, similarity: 0.5 }],
    });
    expect(await repository.searchSimilarWithStatus([0.1])).toEqual({ status: 'ok', results: [] });
  });

  it('skips SQL for an empty allow-list', async () => {
    createQueryBuilderMock.mockClear();
    expect(await repository.searchSimilarWithStatus([0.1], 1, 0, ['tool'], ['chat'], [])).toEqual({
      status: 'ok',
      results: [],
    });
    expect(createQueryBuilderMock).not.toHaveBeenCalled();
  });

  it('distinguishes fallback placeholders from a failed fallback', async () => {
    const embedding = new VectorEmbedding();
    const getMany = jest.fn().mockResolvedValueOnce([embedding]).mockRejectedValueOnce(new Error());
    const orderBy = jest.fn().mockReturnThis();
    getRepositoryMock.mockReturnValue({
      createQueryBuilder: () => ({ orderBy, take: () => ({ getMany }) }),
    });
    getRawManyMock.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
    expect(await repository.searchSimilarWithStatus([0.1])).toEqual({
      status: 'degraded',
      results: [{ embedding, similarity: 0.5 }],
    });
    expect(orderBy).toHaveBeenCalledWith('vector_embedding.id', 'ASC');
    expect(await repository.searchSimilarWithStatus([0.1])).toEqual({
      status: 'error',
      results: [],
    });
  });
});

describe('VectorEmbeddingRepository.searchSimilar server scoping', () => {
  it.each([false, true])(
    'restricts tool IDs before top-k, including fallback=%s',
    async (fallback) => {
      const builder: Record<string, jest.Mock> = {};
      for (const method of ['where', 'andWhere', 'setParameter', 'orderBy', 'take'])
        builder[method] = jest.fn(() => builder);
      builder.getMany = jest.fn(async () => []);
      getRepositoryMock.mockReturnValue({ createQueryBuilder: () => builder });
      if (fallback) getRawManyMock.mockRejectedValueOnce(new Error('vector operator unavailable'));
      const ids = ['chat:chat-read'];
      await new VectorEmbeddingRepository().searchSimilar(
        [0.1, 0.2],
        1,
        0.3,
        ['tool'],
        ['chat'],
        ids,
      );
      if (fallback) {
        expect(builder.andWhere).toHaveBeenCalledWith(
          'vector_embedding.content_id IN (:...allowedContentIds)',
          { allowedContentIds: ids },
        );
        expect(builder.andWhere.mock.invocationCallOrder.at(-1)).toBeLessThan(
          builder.getMany.mock.invocationCallOrder[0],
        );
      } else {
        expect(andWhereCalls).toContainEqual({
          clause: 'vector_embedding.content_id IN (:...allowedContentIds)',
          parameters: { allowedContentIds: ids },
        });
      }
      createQueryBuilderMock.mockClear();
      expect(
        await new VectorEmbeddingRepository().searchSimilar([0.1], 1, 0, ['tool'], ['chat'], []),
      ).toEqual([]);
      expect(createQueryBuilderMock).not.toHaveBeenCalled();
    },
  );

  beforeEach(() => {
    jest.clearAllMocks();
    andWhereCalls.length = 0;
    getRawManyMock.mockResolvedValue([]);
  });

  const scopeCall = () => andWhereCalls.find((call) => call.clause.includes('content_id'));

  it('does not restrict by server when no server names are given', async () => {
    const repository = new VectorEmbeddingRepository();

    await repository.searchSimilar([0.1, 0.2], 10, 0.3, ['tool']);

    expect(scopeCall()).toBeUndefined();
  });

  it('restricts by server in SQL so the limit counts usable rows', async () => {
    const repository = new VectorEmbeddingRepository();

    await repository.searchSimilar([0.1, 0.2], 10, 0.3, ['tool'], ['alpha', 'beta']);

    const call = scopeCall();
    // Tools are keyed `<serverName>:<toolName>` and the server-level row is
    // keyed `<serverName>`, so both forms have to match.
    expect(call?.clause).toBe(
      '(vector_embedding.content_id IN (:...scopedServerNames)' +
        " OR vector_embedding.content_id LIKE :scopedServerPrefix0 ESCAPE '\\'" +
        " OR vector_embedding.content_id LIKE :scopedServerPrefix1 ESCAPE '\\')",
    );
    expect(call?.parameters).toEqual({
      scopedServerNames: ['alpha', 'beta'],
      scopedServerPrefix0: 'alpha:%',
      scopedServerPrefix1: 'beta:%',
    });
  });

  it('escapes LIKE wildcards in server names', async () => {
    const repository = new VectorEmbeddingRepository();

    await repository.searchSimilar([0.1, 0.2], 10, 0.3, ['tool'], ['we_ird%name']);

    expect(scopeCall()?.parameters).toEqual({
      scopedServerNames: ['we_ird%name'],
      scopedServerPrefix0: 'we\\_ird\\%name:%',
    });
  });

  it('ignores empty server names instead of matching everything', async () => {
    const repository = new VectorEmbeddingRepository();

    await repository.searchSimilar([0.1, 0.2], 10, 0.3, ['tool'], ['']);

    expect(scopeCall()).toBeUndefined();
  });
});
