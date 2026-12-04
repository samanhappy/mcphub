/**
 * Turn one predefined GraphQL operation document plus an explicitly supplied
 * schema into an MCP tool definition (#1657).
 *
 * Everything here is pure: parsing, read-only enforcement, validation against
 * the schema, and JSON Schema derivation for the operation's variables. The
 * client owns I/O and execution.
 */
import {
  GraphQLError,
  Kind,
  TypeInfo,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isScalarType,
  parse,
  print,
  typeFromAST,
  validate,
  valueFromAST,
  visit,
  visitWithTypeInfo,
  type DefinitionNode,
  type DocumentNode,
  type GraphQLInputType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type VariableDefinitionNode,
} from 'graphql';

export class GraphQLOperationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GraphQLOperationError';
  }
}

export interface GraphQLOperationTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Printable document to send upstream, with model-facing descriptions removed. */
  document: string;
  warnings: string[];
}

type JsonSchema = Record<string, unknown>;

const BUILT_IN_SCALAR_TYPES: Record<string, string> = {
  String: 'string',
  ID: 'string',
  Int: 'integer',
  Float: 'number',
  Boolean: 'boolean',
};

export function buildOperationTool(
  schema: GraphQLSchema,
  source: string,
  overrides: { description?: string } = {},
): GraphQLOperationTool {
  const document = parseDocument(source);
  const operation = singleOperation(document);

  if (operation.operation !== 'query') {
    throw new GraphQLOperationError(
      `Operation must be a query; ${operation.operation} is not supported`,
    );
  }
  if (!operation.name) {
    throw new GraphQLOperationError('Operation must be named');
  }

  const validationErrors = validate(schema, document);
  if (validationErrors.length > 0) {
    throw new GraphQLOperationError(
      `Operation '${operation.name.value}' is invalid against the schema: ${validationErrors
        .map((error) => error.message)
        .join('; ')}`,
    );
  }

  const name = operation.name.value;
  const warnings: string[] = [];
  const inputSchema = buildInputSchema(schema, document, operation, warnings);

  return {
    name,
    description: resolveToolDescription(schema, operation, source, overrides.description),
    inputSchema,
    document: print(withoutDescriptions(document)),
    warnings,
  };
}

function parseDocument(source: string): DocumentNode {
  try {
    return parse(source);
  } catch (error) {
    if (error instanceof GraphQLError) {
      throw new GraphQLOperationError(`Failed to parse operation: ${error.message}`, {
        cause: error,
      });
    }
    throw error;
  }
}

function singleOperation(document: DocumentNode): OperationDefinitionNode {
  const operations = document.definitions.filter(
    (definition): definition is OperationDefinitionNode =>
      definition.kind === Kind.OPERATION_DEFINITION,
  );
  if (operations.length !== 1) {
    throw new GraphQLOperationError(
      `Document must contain exactly one operation, found ${operations.length}`,
    );
  }
  return operations[0];
}

// Descriptions are a GraphQL September 2025 addition to executable definitions.
// They exist here only to describe the tool to a model, so they are removed
// before the document reaches an endpoint that may not support them.
function withoutDescriptions(document: DocumentNode): DocumentNode {
  return {
    ...document,
    definitions: document.definitions.map((definition): DefinitionNode => {
      if (definition.kind !== Kind.OPERATION_DEFINITION && definition.kind !== Kind.FRAGMENT_DEFINITION) {
        return definition;
      }
      const { description: _description, ...rest } = definition;
      if (definition.kind === Kind.OPERATION_DEFINITION && definition.variableDefinitions) {
        return {
          ...rest,
          variableDefinitions: definition.variableDefinitions.map(
            ({ description: _variableDescription, ...variable }) => variable,
          ),
        } as DefinitionNode;
      }
      return rest as DefinitionNode;
    }),
  };
}

function buildInputSchema(
  schema: GraphQLSchema,
  document: DocumentNode,
  operation: OperationDefinitionNode,
  warnings: string[],
): JsonSchema {
  const definitions: Record<string, JsonSchema> = {};
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const argumentDescriptions = collectArgumentDescriptions(schema, document);

  for (const variable of operation.variableDefinitions ?? []) {
    const variableName = variable.variable.name.value;
    // validate() has already rejected a variable whose type is not an input
    // type, so the wider typeFromAST return type is safe to narrow here.
    const type = typeFromAST(schema, variable.type) as GraphQLInputType | undefined;
    if (!type) {
      throw new GraphQLOperationError(`Unknown type for variable $${variableName}`);
    }

    const property = nullableTypeToJsonSchema(
      type,
      definitions,
      warnings,
      `Variable $${variableName}`,
    );
    const description = resolveVariableDescription(
      variableDocstring(variable),
      leadingComments(document.loc?.source.body ?? '', variable.loc?.start),
      argumentDescriptions.get(variableName),
    );
    if (description) {
      property.description = description;
    }

    const defaultValue = variable.defaultValue
      ? valueFromAST(variable.defaultValue, type)
      : undefined;
    if (defaultValue !== undefined) {
      property.default = defaultValue;
    }

    properties[variableName] = property;
    if (isNonNullType(type) && defaultValue === undefined) {
      required.push(variableName);
    }
  }

  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    ...(Object.keys(definitions).length > 0 ? { $defs: definitions } : {}),
  };
}

function variableDocstring(variable: VariableDefinitionNode): string | undefined {
  return variable.description?.value;
}

function resolveVariableDescription(
  docstring: string | undefined,
  comment: string | undefined,
  argumentDescription: string | undefined,
): string | undefined {
  return docstring ?? comment ?? argumentDescription;
}

// Variable descriptions come from the schema argument the variable is passed
// to, so a document that adds nothing still exposes the API's own wording.
function collectArgumentDescriptions(
  schema: GraphQLSchema,
  document: DocumentNode,
): Map<string, string> {
  const descriptions = new Map<string, string>();
  const typeInfo = new TypeInfo(schema);
  visit(
    document,
    visitWithTypeInfo(typeInfo, {
      Argument(node) {
        if (node.value.kind !== Kind.VARIABLE) return;
        const variableName = node.value.name.value;
        if (descriptions.has(variableName)) return;
        const argument = typeInfo.getArgument();
        if (argument?.description) {
          descriptions.set(variableName, argument.description);
        }
      },
    }),
  );
  return descriptions;
}

// Collect the `#` comment lines directly above a node. Blank lines are skipped
// so indentation inside a multi-line document does not break the scan.
function leadingComments(source: string, start: number | undefined): string | undefined {
  if (start === undefined) return undefined;
  const lines = source.slice(0, start).split('\n');
  const collected: string[] = [];
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (line === '') continue;
    if (!line.startsWith('#')) break;
    collected.unshift(line.replace(/^#\s?/, ''));
  }
  return collected.length > 0 ? collected.join('\n') : undefined;
}

function resolveToolDescription(
  schema: GraphQLSchema,
  operation: OperationDefinitionNode,
  source: string,
  override: string | undefined,
): string {
  if (override) return override;
  if (operation.description?.value) return operation.description.value;

  const comments = leadingComments(source, operation.loc?.start);
  if (comments) return comments;

  return schemaDerivedDescription(schema, operation);
}

function schemaDerivedDescription(
  schema: GraphQLSchema,
  operation: OperationDefinitionNode,
): string {
  const rootType = schema.getQueryType();
  const fields = rootType?.getFields() ?? {};
  const descriptions: string[] = [];
  for (const selection of operation.selectionSet.selections) {
    if (selection.kind !== Kind.FIELD) continue;
    const description = fields[selection.name.value]?.description;
    if (description) descriptions.push(description);
  }
  if (descriptions.length > 0) return descriptions.join('\n');
  return `GraphQL query ${operation.name?.value ?? ''}`.trim();
}

function nullableTypeToJsonSchema(
  type: GraphQLInputType,
  definitions: Record<string, JsonSchema>,
  warnings: string[],
  context: string,
): JsonSchema {
  if (isNonNullType(type)) {
    return typeToJsonSchema(type.ofType, definitions, warnings, context);
  }
  // `anyOf` rather than a `type` array: strict function-calling modes accept
  // `anyOf` and this also covers `$ref` members, which cannot carry a type list.
  return { anyOf: [typeToJsonSchema(type, definitions, warnings, context), { type: 'null' }] };
}

function typeToJsonSchema(
  type: GraphQLInputType,
  definitions: Record<string, JsonSchema>,
  warnings: string[],
  context: string,
): JsonSchema {
  if (isNonNullType(type)) {
    return typeToJsonSchema(type.ofType, definitions, warnings, context);
  }
  if (isListType(type)) {
    return {
      type: 'array',
      items: nullableTypeToJsonSchema(type.ofType, definitions, warnings, context),
    };
  }
  return namedTypeToJsonSchema(type, definitions, warnings, context);
}

function namedTypeToJsonSchema(
  type: GraphQLInputType,
  definitions: Record<string, JsonSchema>,
  warnings: string[],
  context: string,
): JsonSchema {
  const named = getNamedType(type);
  const name = named.name;

  if (isScalarType(named)) {
    const builtIn = BUILT_IN_SCALAR_TYPES[name];
    if (builtIn) return { type: builtIn };
    warnings.push(
      `${context} uses custom scalar '${name}', which has no JSON Schema representation; the generated schema accepts any value.`,
    );
    return named.description ? { description: named.description } : {};
  }

  // Register the definition before filling it so a recursive input type
  // references itself instead of expanding indefinitely.
  if (!Object.prototype.hasOwnProperty.call(definitions, name)) {
    definitions[name] = {};
    definitions[name] = isEnumType(named)
      ? enumToJsonSchema(named)
      : isInputObjectType(named)
        ? inputObjectToJsonSchema(named, definitions, warnings)
        : (() => {
            throw new GraphQLOperationError(`Unsupported input type '${name}'`);
          })();
  }

  return { $ref: `#/$defs/${name}` };
}

function enumToJsonSchema(enumType: {
  name: string;
  description?: string | null;
  getValues(): ReadonlyArray<{ name: string; description?: string | null }>;
}): JsonSchema {
  const values = enumType.getValues();
  const valueLines = values.map((value) =>
    value.description ? `${value.name}: ${value.description}` : value.name,
  );
  const description = [enumType.description, `Values:\n${valueLines.join('\n')}`]
    .filter(Boolean)
    .join('\n\n');
  return {
    type: 'string',
    enum: values.map((value) => value.name),
    description,
  };
}

function inputObjectToJsonSchema(
  inputType: {
    name: string;
    description?: string | null;
    getFields(): Record<
      string,
      {
        type: GraphQLInputType;
        description?: string | null;
        defaultValue?: unknown;
      }
    >;
  },
  definitions: Record<string, JsonSchema>,
  warnings: string[],
): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];

  for (const [fieldName, field] of Object.entries(inputType.getFields())) {
    const property = nullableTypeToJsonSchema(
      field.type,
      definitions,
      warnings,
      `Input field ${inputType.name}.${fieldName}`,
    );
    if (field.description) property.description = field.description;
    if (field.defaultValue !== undefined) property.default = field.defaultValue;
    properties[fieldName] = property;
    if (isNonNullType(field.type) && field.defaultValue === undefined) {
      required.push(fieldName);
    }
  }

  return {
    type: 'object',
    ...(inputType.description ? { description: inputType.description } : {}),
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}
