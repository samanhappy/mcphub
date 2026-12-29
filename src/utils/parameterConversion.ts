import { isFaithfulNumber } from './faithfulNumber.js';
import { logger } from './logger.js';
/**
 * Utility functions for converting parameter types based on JSON schema definitions
 */

/**
 * Resolve the schema that decides how a value is converted. A `type` list or an
 * `anyOf`/`oneOf` union that has exactly one non-null member (the usual encoding of a
 * nullable parameter) is treated as that member; anything more ambiguous is left alone.
 */
function resolveEffectiveSchema(propDef: Record<string, any>): Record<string, any> {
  if (Array.isArray(propDef.type)) {
    const types = propDef.type.filter((type: unknown) => type !== 'null');
    return types.length === 1 ? { ...propDef, type: types[0] } : propDef;
  }
  if (propDef.type === undefined) {
    for (const key of ['anyOf', 'oneOf']) {
      if (!Array.isArray(propDef[key])) continue;
      // A true schema accepts every value, so coercion could change an already valid input.
      if (propDef[key].includes(true)) return propDef;
      const members = propDef[key].filter(
        (member: any) => member && typeof member === 'object' && member.type !== 'null',
      );
      if (members.length === 1) {
        const rest = { ...propDef };
        delete rest[key];
        return resolveEffectiveSchema({ ...rest, ...members[0] });
      }
    }
  }
  return propDef;
}

/** True when the original schema explicitly accepts JSON null. */
function schemaAllowsNull(propDef: Record<string, any>): boolean {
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

/**
 * Parse a string holding a JSON array, such as `["a","b"]` from a query string.
 * Splitting it on commas instead would keep the brackets and quotes in the items.
 * Returns undefined for anything that is not a JSON array.
 */
function parseJsonArray(value: string): unknown[] | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith('[')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const NON_STRING_COERCIBLE_TYPES = ['integer', 'number', 'boolean', 'array', 'object'];

/**
 * Convert parameters to their proper types based on the tool's input schema
 * This ensures that form-submitted string values are converted to the correct types
 * (e.g., numbers, booleans, arrays) before being passed to MCP tools.
 *
 * @param params - The parameters to convert (typically from form submission)
 * @param inputSchema - The JSON schema definition for the tool's input
 * @returns The converted parameters with proper types
 */
export function convertParametersToTypes(
  params: Record<string, any>,
  inputSchema: Record<string, any>,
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

    const effectiveDef = resolveEffectiveSchema(propDef);
    const propType = effectiveDef.type;

    try {
      if (
        typeof value === 'string' &&
        value.trim() === 'null' &&
        NON_STRING_COERCIBLE_TYPES.includes(propType) &&
        schemaAllowsNull(propDef)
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
          const rawItemsDef =
            effectiveDef.items &&
            typeof effectiveDef.items === 'object' &&
            !Array.isArray(effectiveDef.items)
              ? effectiveDef.items
              : undefined;
          const itemsDef = rawItemsDef ? resolveEffectiveSchema(rawItemsDef) : undefined;
          const jsonItems = typeof value === 'string' ? parseJsonArray(value) : undefined;
          let items =
            jsonItems !== undefined
              ? jsonItems
              : typeof value === 'string' && value.includes(',') && itemsDef?.type !== 'object'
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
            convertedParams[key] = items.map(
              (item) =>
                convertParametersToTypes({ item }, { properties: { item: rawItemsDef } }).item,
            );
          } else {
            convertedParams[key] = items;
          }
          break;
        }

        case 'object':
          // Handle object conversion if needed
          if (typeof value === 'string') {
            try {
              const parsed = JSON.parse(value);
              if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                convertedParams[key] = parsed;
              } else {
                convertedParams[key] = value;
              }
            } catch {
              // If parsing fails, keep as is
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
