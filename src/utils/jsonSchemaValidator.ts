import type {
  jsonSchemaValidator,
  JsonSchemaType,
  JsonSchemaValidatorResult,
} from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';

const DEFAULT_MAX_CACHE_SIZE = 512;

type CachedValidatorEntry = {
  validator: (input: unknown) => JsonSchemaValidatorResult<unknown>;
  schema: JsonSchemaType;
};

type AjvLike = {
  removeSchema?: (schemaKeyRef?: unknown) => unknown;
};

type AjvDelegateInternals = {
  _ajv?: AjvLike;
  _ajv2019?: AjvLike;
  _ajvDraft7?: AjvLike;
};

/**
 * Produce a deterministic JSON key with sorted object keys so structurally
 * identical schemas returned by repeated JSON.parse() calls share one entry.
 * Returns undefined for circular or non-serializable inputs.
 */
function canonicalizeSchema(value: unknown, seen = new Set<object>()): string | undefined {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (const item of value) {
        const serialized = canonicalizeSchema(item, seen);
        if (serialized === undefined) {
          if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
            items.push('null');
          } else {
            return undefined;
          }
        } else {
          items.push(serialized);
        }
      }
      return `[${items.join(',')}]`;
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      // JSON from another realm has its own Object.prototype. Exclude class
      // instances and custom prototype chains from structural cache keys.
      const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
      if (
        Object.getPrototypeOf(proto) !== null ||
        typeof ctor !== 'function' ||
        Function.prototype.toString.call(ctor) !== Function.prototype.toString.call(Object)
      ) {
        return undefined;
      }
    }

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const prop = record[key];
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
        continue;
      }
      const serialized = canonicalizeSchema(prop, seen);
      if (serialized === undefined) {
        return undefined;
      }
      entries.push(`${JSON.stringify(key)}:${serialized}`);
    }
    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Validator that tolerates schemas AJV cannot compile (e.g. an unresolvable
 * $ref such as `#/$defs/ScreenInstance` with no matching `$defs` in scope)
 * and deduplicates / bounds compiled schemas so repeated `tools/list` refreshes
 * do not leak into AJV's internal object-identity `_cache` Map.
 *
 * The MCP SDK compiles outputSchema validators when tools are called. The default
 * AjvJsonSchemaValidator throws on an unresolvable $ref, preventing the affected
 * tool from being called. This wrapper keeps strict validation for well-formed
 * schemas and only degrades the offending schema to a passthrough (skip output
 * validation) instead of throwing.
 */
export class ResilientJsonSchemaValidator implements jsonSchemaValidator {
  private readonly delegate = new AjvJsonSchemaValidator();
  private readonly cache = new Map<string, CachedValidatorEntry>();
  private readonly maxCacheSize: number;

  constructor(maxCacheSize = DEFAULT_MAX_CACHE_SIZE) {
    this.maxCacheSize = Math.max(0, Math.floor(maxCacheSize));
  }

  getValidator<T>(schema: JsonSchemaType): (input: unknown) => JsonSchemaValidatorResult<T> {
    const cacheKey = canonicalizeSchema(schema);
    if (cacheKey !== undefined) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        // Refresh LRU recency.
        this.cache.delete(cacheKey);
        this.cache.set(cacheKey, cached);
        return cached.validator as (input: unknown) => JsonSchemaValidatorResult<T>;
      }
    }

    let validator: (input: unknown) => JsonSchemaValidatorResult<T>;
    try {
      validator = this.delegate.getValidator<T>(schema);
    } catch {
      // Uncompilable schema: accept any output rather than block the tool call.
      validator = (input: unknown) => ({ valid: true, data: input as T, errorMessage: undefined });
    }

    if (cacheKey !== undefined && this.maxCacheSize > 0) {
      this.cache.set(cacheKey, {
        validator: validator as (input: unknown) => JsonSchemaValidatorResult<unknown>,
        schema,
      });
      while (this.cache.size > this.maxCacheSize) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.cache.get(oldestKey);
        this.cache.delete(oldestKey);
        if (oldest) {
          this.evictFromAjv(oldest.schema);
        }
      }
    } else {
      this.evictFromAjv(schema);
    }

    return validator;
  }

  private evictFromAjv(schema: JsonSchemaType): void {
    const internals = this.delegate as unknown as AjvDelegateInternals;
    const engines = [internals._ajv, internals._ajv2019, internals._ajvDraft7];
    const schemaId =
      typeof schema === 'object' && schema !== null && typeof (schema as { $id?: unknown }).$id === 'string'
        ? (schema as { $id: string }).$id
        : undefined;

    // Only $id-less schemas are unreachable by $ref; keep $id registrations
    // in AJV so evicting a root schema cannot break cross-schema $ref lookups.
    if (schemaId !== undefined) return;

    for (const engine of engines) {
      if (!engine?.removeSchema) continue;
      try {
        engine.removeSchema(schema);
      } catch {
        // Best-effort cleanup; never fail validation due to cache eviction.
      }
    }
  }
}
