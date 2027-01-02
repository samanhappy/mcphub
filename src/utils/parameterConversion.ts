import { isFaithfulNumber } from './faithfulNumber.js';
import { logger } from './logger.js';
import { resolveLocalRef } from './openApiSchema.js';

/**
 * Utility functions for converting parameter types based on JSON schema definitions
 */

const MAX_UNION_DEPTH = 10;

/**
 * Replace a local `$ref` (how Pydantic models and enums are written) with the schema it
 * points to. A reference that can't be resolved, or that leads back to itself, is left alone.
 */
function followRefs(
  propDef: Record<string, any>,
  rootSchema: Record<string, any>,
): Record<string, any> {
  const seen = new Set<string>();
  let current = propDef;
  while (typeof current.$ref === 'string' && !seen.has(current.$ref)) {
    const { $ref, ...siblings } = current;
    seen.add($ref);
    const target = resolveLocalRef(rootSchema, $ref);
    if (!target || typeof target !== 'object' || Array.isArray(target)) return propDef;
    current = { ...target, ...siblings };
  }
  return current;
}

/**
 * Resolve the schema that decides how a value is converted. A `type` list or an
 * `anyOf`/`oneOf` union that has exactly one non-null member (the usual encoding of a
 * nullable parameter) is treated as that member; anything more ambiguous is left alone.
 */
function resolveEffectiveSchema(
  schema: Record<string, any>,
  rootSchema: Record<string, any>,
  depth = 0,
): Record<string, any> {
  const propDef = followRefs(schema, rootSchema);
  // A union can refer back to itself through a $ref
  if (depth > MAX_UNION_DEPTH) return propDef;
  if (Array.isArray(propDef.type)) {
    const types = propDef.type.filter((type: unknown) => type !== 'null');
    return types.length === 1 ? { ...propDef, type: types[0] } : propDef;
  }
  if (propDef.type === undefined) {
    for (const key of ['anyOf', 'oneOf']) {
      if (!Array.isArray(propDef[key])) continue;
      // A true schema accepts every value, so coercion could change an already valid input.
      if (propDef[key].includes(true)) return propDef;
      const members = propDef[key]
        .filter((member: any) => member && typeof member === 'object')
        .map((member: any) => followRefs(member, rootSchema))
        .filter((member: any) => member.type !== 'null');
      if (members.length === 1) {
        const rest = { ...propDef };
        delete rest[key];
        return resolveEffectiveSchema({ ...rest, ...members[0] }, rootSchema, depth + 1);
      }
    }
  }
  return propDef;
}

/** True when the original schema explicitly accepts JSON null. */
function schemaAllowsNull(schema: Record<string, any>, rootSchema: Record<string, any>): boolean {
  const propDef = followRefs(schema, rootSchema);
  if (propDef.nullable === true) {
    return true;
  }
  if (Array.isArray(propDef.type) && propDef.type.includes('null')) {
    return true;
  }
  for (const key of ['anyOf', 'oneOf']) {
    if (
      Array.isArray(propDef[key]) &&
      propDef[key].some(
        (member: unknown) =>
          !!member && typeof member === 'object' && (member as { type?: unknown }).type === 'null',
      )
    ) {
      return true;
    }
  }
  return false;
}

type JsonReviverContext = { source?: string };
type FaithfulJsonResult =
  | { status: 'ok'; value: unknown }
  | { status: 'unfaithful' }
  | { status: 'invalid' };

/**
 * Parse JSON while rejecting values whose numeric literals would lose precision
 * when converted to IEEE-754 doubles (such as 64-bit snowflake IDs).
 */
function parseJsonFaithfully(text: string): FaithfulJsonResult {
  try {
    if (!/\d(?:\.?\d){15}|\d[eE]/.test(text)) {
      return { status: 'ok', value: JSON.parse(text) };
    }
    let unfaithful = false;
    const value = JSON.parse(text, (_key: string, parsedValue: unknown, ...rest: unknown[]) => {
      if (typeof parsedValue === 'number') {
        const context = rest[0] as JsonReviverContext | undefined;
        if (typeof context?.source === 'string' && !isFaithfulNumber(context.source, parsedValue)) {
          unfaithful = true;
        }
      }
      return parsedValue;
    });
    return unfaithful ? { status: 'unfaithful' } : { status: 'ok', value };
  } catch {
    return { status: 'invalid' };
  }
}

/**
 * Parse a string holding a JSON array, such as `["a","b"]` from a query string.
 * Splitting it on commas instead would keep the brackets and quotes in the items.
 * Returns `{ status: 'unfaithful' }` if a valid JSON array contains a number
 * that a double would round, or `{ status: 'invalid' }` for non-array input.
 */
function parseJsonArray(
  value: string,
): { status: 'ok'; value: unknown[] } | { status: 'unfaithful' } | { status: 'invalid' } {
  const trimmed = value.trim();
  if (!trimmed.startsWith('[')) return { status: 'invalid' };
  const parsed = parseJsonFaithfully(trimmed);
  if (parsed.status === 'unfaithful') return parsed;
  return parsed.status === 'ok' && Array.isArray(parsed.value)
    ? { status: 'ok', value: parsed.value }
    : { status: 'invalid' };
}

const NON_STRING_COERCIBLE_TYPES = ['integer', 'number', 'boolean', 'array', 'object'];

/**
 * Convert parameters to their proper types based on the tool's input schema
 * This ensures that form-submitted string values are converted to the correct types
 * (e.g., numbers, booleans, arrays) before being passed to MCP tools.
 *
 * @param params - The parameters to convert (typically from form submission)
 * @param inputSchema - The JSON schema definition for the tool's input
 * @param rootSchema - The schema that local `$ref`s point into
 * @returns The converted parameters with proper types
 */
export function convertParametersToTypes(
  params: Record<string, any>,
  inputSchema: Record<string, any>,
  rootSchema: Record<string, any> = inputSchema,
): Record<string, any> {
  if (!inputSchema || typeof inputSchema !== 'object' || !inputSchema.properties) {
    return params;
  }

  const convertedParams: Record<string, any> = {};
  const properties = inputSchema.properties;

  for (const [key, value] of Object.entries(params)) {
    const propDef = properties[key];
    if (!propDef || typeof propDef !== 'object') {
      // No schema definition found, keep as is
      convertedParams[key] = value;
      continue;
    }

    const effectiveDef = resolveEffectiveSchema(propDef, rootSchema);
    const propType = effectiveDef.type;

    try {
      if (
        typeof value === 'string' &&
        value.trim() === 'null' &&
        NON_STRING_COERCIBLE_TYPES.includes(propType) &&
        schemaAllowsNull(propDef, rootSchema)
      ) {
        convertedParams[key] = null;
        continue;
      }

      switch (propType) {
        case 'integer':
        case 'number':
          // Convert string to number
          if (typeof value === 'string') {
            // Parse the complete decimal value, not a numeric prefix.
            const normalized = value.trim();
            const numValue = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)
              ? Number(normalized)
              : NaN;
            // As in the CLI, a value a double would change (a snowflake ID past
            // Number.MAX_SAFE_INTEGER) stays a string instead of becoming another number.
            convertedParams[key] =
              Number.isFinite(numValue) &&
              (propType !== 'integer' || Number.isInteger(numValue)) &&
              isFaithfulNumber(normalized.replace(/^\+/, ''), numValue)
                ? numValue
                : value;
          } else {
            convertedParams[key] = value;
          }
          break;

        case 'boolean':
          // Convert string to boolean
          if (typeof value === 'string') {
            // Like invalid numbers, a string that is not a boolean is left for the
            // tool's schema validation instead of being sent as `false`.
            const normalized = value.trim().toLowerCase();
            convertedParams[key] =
              normalized === 'true' || normalized === '1'
                ? true
                : normalized === 'false' || normalized === '0' || normalized === ''
                  ? false
                  : value;
          } else {
            convertedParams[key] = value;
          }
          break;

        case 'array': {
          // Handle array conversion if needed: a JSON array string (as the object
          // case accepts JSON objects) or comma-separated values.
          const prefixCount = Array.isArray(effectiveDef.prefixItems)
            ? effectiveDef.prefixItems.length
            : 0;
          const rawItemsDef =
            effectiveDef.items &&
            typeof effectiveDef.items === 'object' &&
            !Array.isArray(effectiveDef.items)
              ? effectiveDef.items
              : undefined;
          const itemsDef = rawItemsDef
            ? resolveEffectiveSchema(rawItemsDef, rootSchema)
            : undefined;
          const jsonItems =
            typeof value === 'string' ? parseJsonArray(value) : ({ status: 'invalid' } as const);
          if (jsonItems.status === 'unfaithful') {
            convertedParams[key] = value;
            break;
          }
          let items =
            jsonItems.status === 'ok'
              ? jsonItems.value
              : typeof value === 'string' &&
                  value.includes(',') &&
                  !(prefixCount === 0 && itemsDef?.type === 'object')
                ? value.split(',').map((item) => item.trim())
                : value;
          if (
            !Array.isArray(items) &&
            items !== '' &&
            ['string', 'number', 'boolean'].includes(typeof items)
          ) {
            // A single query or form value arrives as a scalar; the schema wants an array
            items = [items];
          }
          if (
            Array.isArray(items) &&
            ['integer', 'number', 'boolean', 'object'].includes(itemsDef?.type)
          ) {
            convertedParams[key] = items.map((item, index) =>
              index < prefixCount
                ? item
                : convertParametersToTypes(
                    { item },
                    { properties: { item: rawItemsDef } },
                    rootSchema,
                  ).item,
            );
          } else {
            convertedParams[key] = items;
          }
          break;
        }

        case 'object':
          // Handle object conversion if needed
          if (typeof value === 'string') {
            const parsed = parseJsonFaithfully(value);
            if (
              parsed.status === 'ok' &&
              parsed.value !== null &&
              typeof parsed.value === 'object' &&
              !Array.isArray(parsed.value)
            ) {
              convertedParams[key] = parsed.value;
            } else {
              convertedParams[key] = value;
            }
          } else {
            convertedParams[key] = value;
          }
          break;

        default:
          // For string and other types, keep as is
          convertedParams[key] = value;
          break;
      }
    } catch (error) {
      // If conversion fails, keep the original value
      logger.warn(`Failed to convert parameter '${key}' to type '${propType}':`, error);
      convertedParams[key] = value;
    }
  }

  return convertedParams;
}
