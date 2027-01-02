/**
 * Convert schema fragments between MCP JSON Schema and OpenAPI 3.0.x.
 */

type Schema = Record<string, any>;

/** Schemas by JSON Pointer. `true` and `false` are schemas too. */
type Definitions = Record<string, Schema | boolean>;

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
    const pointer = decodeURIComponent(ref);
    // Anything else after the # is the name of an anchor
    return pointer === '#' || pointer.startsWith('#/') ? pointer : undefined;
  } catch {
    return undefined;
  }
}

function isNullSchema(member: unknown): boolean {
  if (!member || typeof member !== 'object') return false;
  const { type, enum: values } = member as Schema;
  return type === undefined && Array.isArray(values) && values.length === 1 && values[0] === null;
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

/** Look up a local `$ref` such as `#/$defs/Filter`. Returns undefined if it can't be resolved. */
export function resolveLocalRef(rootSchema: Schema, ref: string): unknown {
  const pointer = localPointer(ref);
  return pointer === undefined ? undefined : resolvePointer(rootSchema, pointer);
}

/**
 * Collect the local definitions of a tool input schema, keyed by JSON Pointer.
 */
export function collectDefinitions(rootSchema: Schema): Definitions {
  const definitions: Definitions = {};
  for (const container of ['$defs', 'definitions']) {
    for (const [name, schema] of Object.entries<Schema | boolean>(rootSchema[container] ?? {})) {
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
      if (typeof target === 'boolean' || (target && typeof target === 'object')) {
        definitions[pointer] = target;
      }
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

// Keywords without an OpenAPI 3.0 counterpart that restrict the accepted values
const LOST_RESTRICTIONS = [
  'patternProperties',
  'propertyNames',
  'contains',
  'if',
  'dependencies',
  'dependentRequired',
  'dependentSchemas',
  'unevaluatedItems',
  'unevaluatedProperties',
  '$dynamicRef',
  '$recursiveRef',
];

const BOUNDS = [
  { bound: 'minimum', exclusive: 'exclusiveMinimum', direction: 1 },
  { bound: 'maximum', exclusive: 'exclusiveMaximum', direction: -1 },
] as const;

interface Conversion {
  definitions: Definitions;
  /** The references that are being inlined */
  resolving: string[];
  /** Set when a converted schema may accept more values than the original */
  loosened: boolean;
}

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
 *
 * The result may accept more values than the original, but it should never reject a value that
 * the original accepts. A `not` is therefore left out and a `oneOf` becomes an `anyOf` if one
 * of their schemas can't be converted exactly.
 */
export function toOpenApiSchema(schema: unknown, definitions: Definitions = {}): any {
  return convertSchema(schema, { definitions, resolving: [], loosened: false });
}

function convertSchema(schema: unknown, context: Conversion): any {
  if (typeof schema === 'boolean') {
    return schema ? {} : { not: {} };
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  const { $ref, $defs: _defs, definitions: _definitions, ...rest } = schema as Schema;
  const node = keepSupportedKeywords(
    convertChildren(convertTuple(rest, context), context),
    context,
  );

  if (typeof $ref === 'string') {
    const pointer = localPointer($ref);
    if (
      pointer !== undefined &&
      Object.prototype.hasOwnProperty.call(context.definitions, pointer)
    ) {
      let target: Schema = {};
      if (context.resolving.includes(pointer)) {
        context.loosened = true;
      } else {
        context.resolving.push(pointer);
        target = convertSchema(context.definitions[pointer], context);
        context.resolving.pop();
      }
      return normalizeNullability(mergeSchemas(target, node));
    }
    // Not a reference this converter can resolve; keep it as written
    return { $ref, ...node };
  }

  return normalizeNullability(node);
}

/** Convert schemas and report whether one of them had to be loosened. */
function convertTracked(schemas: unknown[], context: Conversion): [any[], boolean] {
  const loosenedBefore = context.loosened;
  context.loosened = false;
  const converted = schemas.map((schema) => convertSchema(schema, context));
  const { loosened } = context;
  context.loosened ||= loosenedBefore;
  return [converted, loosened];
}

function convertChildren(node: Schema, context: Conversion): Schema {
  const converted: Schema = {};
  let alternatives: Schema[] | undefined;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      converted.properties = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [name, convertSchema(property, context)]),
      );
    } else if (key === 'additionalProperties' && typeof value === 'boolean') {
      converted[key] = value;
    } else if (['items', 'additionalProperties'].includes(key)) {
      converted[key] = convertSchema(value, context);
    } else if (['allOf', 'anyOf'].includes(key) && Array.isArray(value)) {
      converted[key] = value.map((member) => convertSchema(member, context));
    } else if (key === 'not') {
      const [[excluded], loosened] = convertTracked([value], context);
      if (!loosened) converted.not = excluded;
    } else if (key === 'oneOf' && Array.isArray(value)) {
      const [members, loosened] = convertTracked(value, context);
      if (loosened) alternatives = members;
      else converted.oneOf = members;
    } else {
      converted[key] = value;
    }
  }
  return alternatives ? addAnyOf(converted, alternatives) : converted;
}

function addAnyOf(node: Schema, members: Schema[]): Schema {
  return node.anyOf === undefined
    ? { ...node, anyOf: members }
    : { ...node, allOf: [...(node.allOf ?? []), normalizeNullability({ anyOf: members })] };
}

function convertTuple(node: Schema, context: Conversion): Schema {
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
  if (unique.length > 1) {
    context.loosened = true;
    result.items = { anyOf: unique };
  } else {
    result.items = unique[0] ?? {};
  }
  return result;
}

function keepSupportedKeywords(node: Schema, context: Conversion): Schema {
  const result: Schema = { ...node };

  for (const { bound, exclusive, direction } of BOUNDS) {
    const limit = result[exclusive];
    if (typeof limit !== 'number') continue;
    if (typeof result[bound] === 'number' && (result[bound] - limit) * direction > 0) {
      delete result[exclusive];
    } else {
      result[bound] = limit;
      result[exclusive] = true;
    }
  }

  if (LOST_RESTRICTIONS.some((key) => result[key] !== undefined)) {
    context.loosened = true;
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

/** `nullable` has no effect on the schemas in these keywords, so they would still reject null. */
function isCombination(schema: Schema): boolean {
  return ['allOf', 'anyOf', 'oneOf', 'not'].some((key) => schema?.[key] !== undefined);
}

/**
 * Combine two converted schemas that both apply. The keywords of `own` take priority, except
 * that the stricter bound is kept.
 */
function mergeSchemas(base: Schema, own: Schema): Schema {
  const merged: Schema = { ...base, ...own };
  for (const { bound, exclusive, direction } of BOUNDS) {
    if (typeof base[bound] !== 'number' || typeof own[bound] !== 'number') continue;
    const difference = (base[bound] - own[bound]) * direction;
    const stricter = difference > 0 || (difference === 0 && base[exclusive]) ? base : own;
    merged[bound] = stricter[bound];
    if (stricter[exclusive]) merged[exclusive] = true;
    else delete merged[exclusive];
  }
  return merged;
}

function normalizeNullability(node: Schema): Schema {
  let result: Schema = { ...node };
  let nullable = false;

  if (result.const !== undefined) {
    result.enum = [result.const];
    delete result.const;
  }

  if (result.type === 'null') {
    result.type = ['null'];
  }
  if (Array.isArray(result.type)) {
    const types = result.type.filter((type: unknown) => type !== 'null');
    const acceptsNull = types.length !== result.type.length;
    if (types.length === 0) {
      delete result.type;
      if (acceptsNull) result.enum = [null];
    } else if (types.length === 1) {
      result.type = types[0];
      if (acceptsNull) {
        result.nullable = true;
      }
    } else {
      delete result.type;
      const members: Schema[] = types.map((type: unknown) => addMissingItems({ type }));
      if (acceptsNull) {
        members[0] = markNullable(members[0], false);
      }
      result = addAnyOf(result, members);
    }
  }

  for (const key of ['anyOf', 'oneOf']) {
    if (!Array.isArray(result[key]) || !result[key].some(isNullSchema)) continue;
    const members = result[key].filter((member: unknown) => !isNullSchema(member));
    delete result[key];
    if (members.length === 1 && !isCombination(members[0])) {
      // The node's own keywords (description, default, ...) take priority over the member's
      result = mergeSchemas(members[0], result);
      nullable = true;
    } else if (members.length > 0) {
      // `nullable` must sit next to a `type`, so it goes on the first member that has one. One
      // member is enough for anyOf, and for oneOf null has to match exactly one member
      const typed = members.findIndex(
        (member: Schema) => typeof member?.type === 'string' && !isCombination(member),
      );
      if (typed >= 0) {
        members[typed] = markNullable(members[typed]);
      } else {
        members.push({ enum: [null] });
      }
      result[key] = members;
    } else {
      result.enum = [null];
    }
  }

  return addMissingItems(nullable ? markNullable(result) : result);
}

/** OpenAPI 3.0 requires `items` when the type is `array`. */
function addMissingItems(schema: Schema): Schema {
  return schema.type === 'array' && schema.items === undefined ? { ...schema, items: {} } : schema;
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
