import type { ServerFormData } from '../types';

export type GraphQLSchemaMode = 'inline' | 'path';

export interface GraphQLSource {
  mode: GraphQLSchemaMode;
  /** The schema document text when inline; the path when reading from a file. */
  value: string;
  /** Directory that bounds every file-backed source. */
  root: string;
  /** True when a file-backed schema or operation needs `root` to be readable. */
  requiresRoot: boolean;
  /** Stable identity of the whole analyzed input, including operations. */
  key: string;
  /** True when every operation entry names the source its mode requires. */
  operationsReady: boolean;
}

export function getGraphQLSource(formData: ServerFormData): GraphQLSource {
  const mode: GraphQLSchemaMode = formData.graphql?.schemaInputMode === 'path' ? 'path' : 'inline';
  const value =
    (mode === 'path' ? formData.graphql?.schemaPath : formData.graphql?.schema)?.trim() || '';
  const root = formData.graphql?.root?.trim() || '';
  const operations = formData.graphql?.operations ?? [];
  const requiresRoot =
    mode === 'path' || operations.some((operation) => operation.inputMode === 'path');

  const operationsReady =
    operations.length > 0 &&
    operations.every((operation) =>
      operation.inputMode === 'path'
        ? Boolean(operation.path?.trim())
        : Boolean(operation.document?.trim()),
    );

  const operationsKey = operations
    .map((operation) =>
      operation.inputMode === 'path'
        ? `path:${operation.path?.trim() || ''}`
        : `inline:${operation.document?.trim() || ''}`,
    )
    .join('\u0000');

  return {
    mode,
    value,
    root,
    requiresRoot,
    operationsReady,
    key: value
      ? `${mode}:${value}\u0000${requiresRoot ? `root:${root}\u0000` : ''}${operationsKey}`
      : '',
  };
}

export function isGraphQLSourceReady(source: GraphQLSource): boolean {
  return (
    Boolean(source.value) &&
    source.operationsReady &&
    (!source.requiresRoot || Boolean(source.root))
  );
}

export function shouldAutoAnalyzeGraphQLSource(options: {
  isEdit: boolean;
  serverType: ServerFormData['type'];
  endpoint: string;
  source: GraphQLSource;
  analyzedSourceKey: string | null;
}): boolean {
  if (options.isEdit || options.serverType !== 'graphql') return false;

  let endpointIsHttp: boolean;
  try {
    const url = new URL(options.endpoint.trim());
    endpointIsHttp = url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    endpointIsHttp = false;
  }

  return (
    endpointIsHttp &&
    isGraphQLSourceReady(options.source) &&
    options.source.key !== options.analyzedSourceKey
  );
}
