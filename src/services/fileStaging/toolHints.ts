const STAGING_MARKER = '[File staging]';

const PROPERTY_HINTS = {
  input:
    '[File staging input: pass a ready mcpfile:// ref from mcphub_file_upload (with content_base64) or mcphub_file_request_upload instead of a local path.]',
  output:
    '[File staging output: pass a reserved mcpfile:// ref from mcphub_file_upload (without content_base64) instead of a local path; retrieve the result via mcphub_file_status / mcphub_file_download.]',
};

const uniqueParams = (params: readonly string[] = []): string[] => [
  ...new Set(params.map((param) => param.trim()).filter(Boolean)),
];

const isSchemaObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export interface InvalidStagedParam {
  param: string;
  reason: 'missing' | 'non-string';
  declaredType?: string;
}

/**
 * Validate declared staging parameter paths against a known tool input schema.
 *
 * Returns `null` when the schema is unknown (missing `properties`), or when
 * every declared path resolves in `properties` to a `string` (or untyped) leaf.
 */
export const findInvalidStagedParamInSchema = (
  inputSchema: unknown,
  params: readonly string[],
): InvalidStagedParam | null => {
  if (!isSchemaObject(inputSchema) || !isSchemaObject(inputSchema.properties)) {
    return null;
  }
  const root: Record<string, unknown> = { type: 'object', properties: inputSchema.properties };
  for (const rawParam of params) {
    const param = rawParam.trim();
    if (!param) continue;
    let node: unknown = root;
    let missing = false;
    for (const segment of param.split('.')) {
      if (
        !isSchemaObject(node) ||
        !isSchemaObject(node.properties) ||
        !Object.prototype.hasOwnProperty.call(node.properties, segment)
      ) {
        missing = true;
        break;
      }
      const next = node.properties[segment];
      if (next === false) {
        missing = true;
        break;
      }
      node = next;
    }
    if (missing) return { param, reason: 'missing' };
    if (isSchemaObject(node) && typeof node.type === 'string' && node.type !== 'string') {
      return { param, reason: 'non-string', declaredType: node.type };
    }
  }
  return null;
};

const appendHint = (description: unknown, marker: string, hint: string): string => {
  if (typeof description !== 'string' || !description.trim()) return hint;
  return description.includes(marker) ? description : `${description}\n\n${hint}`;
};

/** Copy the schema nodes along a declared path only when its property gains a hint. */
const annotateProperty = (
  schema: Record<string, unknown>,
  path: readonly string[],
  direction: keyof typeof PROPERTY_HINTS,
): Record<string, unknown> => {
  const [name, ...rest] = path;
  const { properties } = schema;
  if (!isSchemaObject(properties) || !Object.prototype.hasOwnProperty.call(properties, name)) {
    return schema;
  }
  const property = properties[name];
  if (!isSchemaObject(property)) return schema;

  let annotatedProperty = property;
  if (rest.length > 0) {
    annotatedProperty = annotateProperty(property, rest, direction);
  } else {
    const description = appendHint(
      property.description,
      `[File staging ${direction}:`,
      PROPERTY_HINTS[direction],
    );
    if (description !== property.description) annotatedProperty = { ...property, description };
  }
  return annotatedProperty === property
    ? schema
    : { ...schema, properties: { ...properties, [name]: annotatedProperty } };
};

/** Add model-facing staging instructions without mutating a shared tool definition. */
export const annotateStagedToolDefinition = <
  T extends { description?: string; inputSchema?: Record<string, unknown> },
>(
  tool: T,
  spec: {
    inputParams?: readonly string[];
    outputParams?: readonly string[];
    /** Exact `server` value accepted by hub upload tools on multi-target routes. */
    server?: string;
  },
): T => {
  const inputParams = uniqueParams(spec.inputParams);
  const outputParams = uniqueParams(spec.outputParams);
  if (inputParams.length === 0 && outputParams.length === 0) return tool;
  if (findInvalidStagedParamInSchema(tool.inputSchema, [...inputParams, ...outputParams])) {
    return tool;
  }

  const notes = [STAGING_MARKER];
  if (inputParams.length > 0) {
    notes.push(
      `Input parameters (${inputParams.join(', ')}) expect ready mcpfile:// refs from mcphub_file_upload with content_base64 or mcphub_file_request_upload after the browser upload is ready.`,
    );
  }
  if (outputParams.length > 0) {
    notes.push(
      `Output parameters (${outputParams.join(', ')}) expect reserved mcpfile:// refs from mcphub_file_upload without content_base64. Retrieve the result via mcphub_file_status and mcphub_file_download.`,
    );
  }
  const server = spec.server?.trim();
  if (server) {
    notes.push(
      `Pass server "${server}" to mcphub_file_upload and mcphub_file_request_upload.`,
    );
  }
  notes.push('Use each ref only once per call. Undeclared parameters stay plain values.');
  const description = appendHint(tool.description, STAGING_MARKER, notes.join(' '));

  let inputSchema = tool.inputSchema;
  if (inputSchema) {
    for (const param of inputParams) {
      inputSchema = annotateProperty(inputSchema, param.split('.'), 'input');
    }
    for (const param of outputParams) {
      inputSchema = annotateProperty(inputSchema, param.split('.'), 'output');
    }
  }

  if (description === tool.description && inputSchema === tool.inputSchema) return tool;
  return inputSchema === tool.inputSchema
    ? { ...tool, description }
    : { ...tool, description, inputSchema };
};
