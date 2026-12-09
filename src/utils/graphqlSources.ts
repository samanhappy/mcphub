/**
 * Resolve one configured GraphQL document source (#1657).
 *
 * A source is either an inline document or a path inside an explicitly
 * configured root. Local reads are a new filesystem surface for MCPHub, so the
 * boundary is enforced on the resolved real path: `..` traversal and symlinks
 * that leave the root are both rejected, and only admin-owned servers may read
 * files at all (matching the OpenAPI `$ref` file resolver's policy).
 */
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

export class GraphQLSourceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GraphQLSourceError';
  }
}

export interface GraphQLDocumentSource {
  inline?: string;
  path?: string;
}

export interface GraphQLSourceContext {
  root?: string;
  allowLocalFiles: boolean;
}

export async function readGraphQLDocument(
  source: GraphQLDocumentSource,
  context: GraphQLSourceContext,
  label: string,
): Promise<string> {
  const inline = typeof source.inline === 'string' ? source.inline : undefined;
  const sourcePath = typeof source.path === 'string' ? source.path.trim() : undefined;
  const hasInline = inline !== undefined && inline.length > 0;
  const hasPath = sourcePath !== undefined && sourcePath.length > 0;

  if (hasInline === hasPath) {
    throw new GraphQLSourceError(
      `GraphQL ${label} must specify exactly one of inline document or path`,
    );
  }
  if (hasInline) {
    return inline as string;
  }

  if (!context.allowLocalFiles) {
    throw new GraphQLSourceError(`GraphQL ${label} path requires an admin-owned server`);
  }
  if (!context.root) {
    throw new GraphQLSourceError(
      `GraphQL ${label} path requires graphql.root to define the allowed directory`,
    );
  }

  const rootReal = await realpath(path.resolve(context.root));
  const targetPath = path.resolve(rootReal, sourcePath as string);
  // Check the lexical path before touching the filesystem: resolving a path
  // outside the root first would turn a missing file into an ENOENT that
  // reveals whether it exists beyond the boundary.
  if (!isInside(rootReal, targetPath)) {
    throw new GraphQLSourceError(`GraphQL ${label} path resolves outside graphql.root`);
  }
  const targetReal = await realpath(targetPath);
  if (!isInside(rootReal, targetReal)) {
    throw new GraphQLSourceError(`GraphQL ${label} path resolves outside graphql.root`);
  }

  return readFile(targetReal, 'utf8');
}

function isInside(root: string, target: string): boolean {
  if (target === root) return true;
  const relative = path.relative(root, target);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}
