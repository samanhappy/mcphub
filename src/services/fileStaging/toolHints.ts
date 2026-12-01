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
  spec: { inputParams?: readonly string[]; outputParams?: readonly string[] },
): T => {
  const inputParams = uniqueParams(spec.inputParams);
  const outputParams = uniqueParams(spec.outputParams);
  if (inputParams.length === 0 && outputParams.length === 0) return tool;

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
