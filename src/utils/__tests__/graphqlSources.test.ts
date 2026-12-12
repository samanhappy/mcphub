import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GraphQLSourceError, readGraphQLDocument } from '../graphqlSources.js';

describe('readGraphQLDocument', () => {
  let root: string;
  let outside: string;
  let allow: { root: string; allowLocalFiles: boolean };

  beforeEach(() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-graphql-source-'));
    root = path.join(base, 'root');
    outside = path.join(base, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, 'schema.graphql'), 'type Query { ok: Boolean }');
    fs.writeFileSync(path.join(outside, 'secret.graphql'), 'type Query { secret: String }');
    allow = { root, allowLocalFiles: true };
  });

  afterEach(() => {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  });

  it('returns an inline document verbatim', async () => {
    await expect(
      readGraphQLDocument({ inline: 'type Query { ok: Boolean }' }, allow, 'schema'),
    ).resolves.toBe('type Query { ok: Boolean }');
  });

  it('reads a file inside the root', async () => {
    await expect(readGraphQLDocument({ path: 'schema.graphql' }, allow, 'schema')).resolves.toBe(
      'type Query { ok: Boolean }',
    );
  });

  it('reads a file addressed with a nested relative path', async () => {
    fs.mkdirSync(path.join(root, 'ops'));
    fs.writeFileSync(path.join(root, 'ops', 'find.graphql'), 'query Find { ok }');

    await expect(readGraphQLDocument({ path: 'ops/find.graphql' }, allow, 'operation')).resolves.toBe(
      'query Find { ok }',
    );
  });

  it('rejects a relative path that traverses outside the root', async () => {
    await expect(
      readGraphQLDocument({ path: '../outside/secret.graphql' }, allow, 'schema'),
    ).rejects.toThrow(
      new GraphQLSourceError("GraphQL schema path resolves outside graphql.root"),
    );
  });

  it('rejects an absolute path outside the root', async () => {
    await expect(
      readGraphQLDocument({ path: path.join(outside, 'secret.graphql') }, allow, 'schema'),
    ).rejects.toThrow(new GraphQLSourceError('GraphQL schema path resolves outside graphql.root'));
  });

  // The boundary must not depend on the target existing: reporting ENOENT for a
  // path outside the root would tell the caller whether that file is there.
  it('rejects a traversing path outside the root even when the target does not exist', async () => {
    await expect(
      readGraphQLDocument({ path: '../outside/absent.graphql' }, allow, 'schema'),
    ).rejects.toThrow(new GraphQLSourceError('GraphQL schema path resolves outside graphql.root'));
  });

  it('rejects a symlink that escapes the root', async () => {
    fs.symlinkSync(path.join(outside, 'secret.graphql'), path.join(root, 'escape.graphql'));

    await expect(readGraphQLDocument({ path: 'escape.graphql' }, allow, 'schema')).rejects.toThrow(
      new GraphQLSourceError('GraphQL schema path resolves outside graphql.root'),
    );
  });

  it('accepts a symlink that stays inside the root', async () => {
    fs.symlinkSync(path.join(root, 'schema.graphql'), path.join(root, 'alias.graphql'));

    await expect(readGraphQLDocument({ path: 'alias.graphql' }, allow, 'schema')).resolves.toBe(
      'type Query { ok: Boolean }',
    );
  });

  it('rejects paths when no root is configured', async () => {
    await expect(
      readGraphQLDocument({ path: 'schema.graphql' }, { allowLocalFiles: true }, 'schema'),
    ).rejects.toThrow(
      new GraphQLSourceError(
        'GraphQL schema path requires graphql.root to define the allowed directory',
      ),
    );
  });

  it('rejects paths for servers that may not read local files', async () => {
    await expect(
      readGraphQLDocument({ path: 'schema.graphql' }, { root, allowLocalFiles: false }, 'schema'),
    ).rejects.toThrow(new GraphQLSourceError('GraphQL schema path requires an admin-owned server'));
  });

  it('rejects an entry that specifies both an inline document and a path', async () => {
    await expect(
      readGraphQLDocument({ inline: 'type Query { ok: Boolean }', path: 'schema.graphql' }, allow, 'schema'),
    ).rejects.toThrow(
      new GraphQLSourceError('GraphQL schema must specify exactly one of inline document or path'),
    );
  });

  it('rejects an entry that specifies neither', async () => {
    await expect(readGraphQLDocument({}, allow, 'schema')).rejects.toThrow(
      new GraphQLSourceError('GraphQL schema must specify exactly one of inline document or path'),
    );
  });

  it('reports a missing file inside the root', async () => {
    await expect(readGraphQLDocument({ path: 'absent.graphql' }, allow, 'schema')).rejects.toThrow(
      /ENOENT|no such file/,
    );
  });
});
