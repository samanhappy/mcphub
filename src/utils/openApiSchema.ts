/**
 * Convert schema fragments between MCP JSON Schema and OpenAPI 3.0.x.
 */

type Schema = Record<string, any>;

/** Convert a JSON-safe OpenAPI input schema without rewriting example/default data. */
export function fromOpenApiSchema(schema: unknown): any {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }

  const { nullable, ...result } = schema as Schema;
  // OpenAPI 3.0 nullable only extends an explicit type; other constraints still apply.
  if (nullable === true && typeof result.type === 'string') {
    result.type = result.type === 'null' ? ['null'] : [result.type, 'null'];
  }
  // OpenAPI 3.0 exclusive bounds are booleans on minimum/maximum; JSON Schema holds the bound.
  for (const [exclusive, bound] of [
    ['exclusiveMinimum', 'minimum'],
    ['exclusiveMaximum', 'maximum'],
  ]) {
    if (result[exclusive] === true && typeof result[bound] === 'number') {
      result[exclusive] = result[bound];
      delete result[bound];
    } else if (typeof result[exclusive] === 'boolean') {
      delete result[exclusive];
    }
  }
  for (const [key, value] of Object.entries(result)) {
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      result[key] = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [name, fromOpenApiSchema(property)]),
      );
    } else if (['items', 'additionalProperties', 'not'].includes(key)) {
      result[key] = fromOpenApiSchema(value);
    } else if (['allOf', 'anyOf', 'oneOf'].includes(key) && Array.isArray(value)) {
      result[key] = value.map(fromOpenApiSchema);
    }
  }
  return result;
}

function localPointer(ref: string): string | undefined {
  if (!ref.startsWith('#')) return undefined;
  try {
    return decodeURIComponent(ref);
  } catch {
    return undefined;
  }
}

function isNullSchema(member: unknown): boolean {
  return !!member && typeof member === 'object' && (member as Schema).type === 'null';
}

function resolvePointer(rootSchema: Schema, pointer: string): unknown {
  if (/~(?![01])/.test(pointer)) return undefined;
  return pointer
    .split('/')
    .slice(1)
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce<any>(
      (node, token) =>
        node && typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, token)
          ? node[token]
          : undefined,
      rootSchema,
    );
}

/**
 * Collect the local definitions of a tool input schema, keyed by JSON Pointer.
 */
export function collectDefinitions(rootSchema: Schema): Record<string, Schema> {
  const definitions: Record<string, Schema> = {};
  for (const container of ['$defs', 'definitions']) {
    for (const [name, schema] of Object.entries<Schema>(rootSchema[container] ?? {})) {
      const token = name.replace(/~/g, '~0').replace(/\//g, '~1');
      definitions[`#/${container}/${token}`] = schema;
    }
  }

  // A reference can also point to where a schema was first used, such as `#/properties/from`
  const collectReferenced = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const { $ref } = node as Schema;
    const pointer = typeof $ref === 'string' ? localPointer($ref) : undefined;
    if (pointer !== undefined && !Object.prototype.hasOwnProperty.call(definitions, pointer)) {
      const target = resolvePointer(rootSchema, pointer);
      if (target && typeof target === 'object') definitions[pointer] = target;
    }
    Object.values(node).forEach(collectReferenced);
  };
  collectReferenced(rootSchema);
  return definitions;
}

// The fields of an OpenAPI 3.0 Schema Object. Any other keyword makes the document invalid.
const OPENAPI_SCHEMA_KEYWORDS = new Set([
  'title',
  'multipleOf',
  'maximum',
  'exclusiveMaximum',
  'minimum',
  'exclusiveMinimum',
  'maxLength',
  'minLength',
  'pattern',
  'maxItems',
  'minItems',
  'uniqueItems',
  'maxProperties',
  'minProperties',
  'required',
  'enum',
  'type',
  'allOf',
  'oneOf',
  'anyOf',
  'not',
  'items',
  'properties',
  'additionalProperties',
  'description',
  'format',
  'default',
  'nullable',
  'discriminator',
  'readOnly',
  'writeOnly',
  'xml',
  'externalDocs',
  'example',
  'deprecated',
]);

/**
 * Rewrite a schema for OpenAPI 3.0:
 * - `type: [..., 'null']` and `anyOf`/`oneOf` members of `{ type: 'null' }` become `nullable: true`
 * - other `type` lists become an `anyOf`
 * - `const` becomes a single-value `enum`
 * - local `$ref`s are inlined, since the root schema they point into is not part of the
 *   generated document. A reference to a definition that is already being inlined
 *   (a recursive schema) becomes an empty schema, which accepts any value.
 * - numeric `exclusiveMinimum`/`exclusiveMaximum` become the boolean next to `minimum`/`maximum`
 * - a tuple becomes an array whose items may match any of the tuple's schemas
 * - the first of the `examples` becomes the `example`
 * - other keywords that OpenAPI 3.0 doesn't have, such as `propertyNames`, are left out
 */
export function toOpenApiSchema(
  schema: unknown,
  definitions: Record<string, Schema> = {},
  resolving: readonly string[] = [],
): any {
  if (Array.isArray(schema)) {
    return schema.map((item) => toOpenApiSchema(item, definitions, resolving));
  }
  if (typeof schema === 'boolean') {
    return schema ? {} : { not: {} };
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  const { $ref, $defs: _defs, definitions: _definitions, ...rest } = schema as Schema;
  const node = keepSupportedKeywords(convertChildren(convertTuple(rest), definitions, resolving));

  if (typeof $ref === 'string') {
    const pointer = localPointer($ref);
    if (pointer !== undefined && Object.prototype.hasOwnProperty.call(definitions, pointer)) {
      const target = resolving.includes(pointer)
        ? {}
        : toOpenApiSchema(definitions[pointer], definitions, [...resolving, pointer]);
      return normalizeNullability({ ...target, ...node });
    }
    // Not a reference this converter can resolve; keep it as written
    return { $ref, ...node };
  }

  return normalizeNullability(node);
}

function convertChildren(
  node: Schema,
  definitions: Record<string, Schema>,
  resolving: readonly string[],
): Schema {
  const converted: Schema = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      converted.properties = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [
          name,
          toOpenApiSchema(property, definitions, resolving),
        ]),
      );
    } else if (key === 'additionalProperties' && typeof value === 'boolean') {
      converted[key] = value;
    } else if (['items', 'additionalProperties', 'not'].includes(key)) {
      converted[key] = toOpenApiSchema(value, definitions, resolving);
    } else if (['allOf', 'anyOf', 'oneOf'].includes(key) && Array.isArray(value)) {
      converted[key] = toOpenApiSchema(value, definitions, resolving);
    } else {
      converted[key] = value;
    }
  }
  return converted;
}

function convertTuple(node: Schema): Schema {
  const { prefixItems, additionalItems, ...result } = node;
  const tuple = [prefixItems, result.items].find(Array.isArray);
  if (!tuple) return result;

  const others = tuple === prefixItems ? result.items : additionalItems;
  if (others === false) {
    result.maxItems = Math.min(result.maxItems ?? tuple.length, tuple.length);
  }
  const members = [...tuple];
  if (!(result.maxItems <= tuple.length)) {
    members.push(others ?? {});
  }
  const unique = [...new Map(members.map((member) => [JSON.stringify(member), member])).values()];
  result.items = unique.length === 1 ? unique[0] : { anyOf: unique };
  return result;
}

function keepSupportedKeywords(node: Schema): Schema {
  const result: Schema = { ...node };

  for (const [exclusive, bound, stricter] of [
    ['exclusiveMinimum', 'minimum', Math.max],
    ['exclusiveMaximum', 'maximum', Math.min],
  ] as const) {
    const limit = result[exclusive];
    if (typeof limit !== 'number') continue;
    if (typeof result[bound] === 'number' && stricter(result[bound], limit) !== limit) {
      delete result[exclusive];
    } else {
      result[bound] = limit;
      result[exclusive] = true;
    }
  }

  if (Array.isArray(result.examples) && result.examples.length && result.example === undefined) {
    result.example = result.examples[0];
  }
  // Without the patterns, additionalProperties would reject the properties that match them
  if (result.patternProperties) {
    delete result.additionalProperties;
  }
  // OpenAPI 3.0 has no empty list here, and no boolean as in JSON Schema draft 3
  if (!Array.isArray(result.required) || result.required.length === 0) {
    delete result.required;
  }

  for (const key of Object.keys(result)) {
    // const is replaced together with null in normalizeNullability()
    if (!OPENAPI_SCHEMA_KEYWORDS.has(key) && key !== 'const' && !key.startsWith('x-')) {
      delete result[key];
    }
  }
  return result;
}

function normalizeNullability(node: Schema): Schema {
  const result: Schema = { ...node };
  let nullable = false;

  if (result.const !== undefined && result.enum === undefined) {
    result.enum = [result.const];
    delete result.const;
  }

  if (Array.isArray(result.type)) {
    const types = result.type.filter((type: unknown) => type !== 'null');
    const acceptsNull = types.length !== result.type.length;
    if (types.length === 0) {
      delete result.type;
    } else if (types.length === 1) {
      result.type = types[0];
      if (acceptsNull) {
        result.nullable = true;
      }
    } else {
      delete result.type;
      const members: Schema[] = types.map((type: unknown) => ({ type }));
      if (acceptsNull) {
        members[0] = markNullable(members[0], false);
      }
      if (result.anyOf === undefined) {
        result.anyOf = members;
      } else {
        result.allOf = [...(result.allOf ?? []), { anyOf: members }];
      }
    }
  }

  for (const key of ['anyOf', 'oneOf']) {
    if (!Array.isArray(result[key]) || !result[key].some(isNullSchema)) continue;
    const members = result[key].filter((member: unknown) => !isNullSchema(member));
    delete result[key];
    if (members.length === 1) {
      // The node's own keywords (description, default, ...) take priority over the member's
      Object.assign(result, { ...members[0], ...result });
      nullable = true;
    } else if (members.length > 1) {
      // `nullable` must sit next to a `type`, so it goes on the first member that has one. One
      // member is enough for anyOf, and for oneOf null has to match exactly one member
      const typed = members.findIndex(
        (member: unknown) => !!member && typeof (member as Schema).type === 'string',
      );
      if (typed >= 0) {
        members[typed] = markNullable(members[typed]);
      } else {
        nullable = true;
      }
      result[key] = members;
    } else {
      nullable = true;
    }
  }

  return nullable ? markNullable(result) : result;
}

/**
 * Make a schema accept null in OpenAPI 3.0. `nullable` only counts next to a `type`, and an
 * `enum` accepts null only when it lists it. `extendEnum` is false when the schema's own enum
 * is meant to keep excluding null.
 */
function markNullable(schema: Schema, extendEnum = true): Schema {
  const marked: Schema = { ...schema };
  const hasEnum = Array.isArray(marked.enum);
  if (hasEnum && extendEnum && !marked.enum.includes(null)) {
    marked.enum = [...marked.enum, null];
  }
  if (typeof marked.type === 'string' || !hasEnum) {
    marked.nullable = true;
  }
  return marked;
}
